import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';
import { nullOrValue, type PageAccessTransition, type PageTransitionSourceDigestInputs, type RawFieldEvidence } from 'src/models/access-components';
import {
  AuthorizationModelError,
  AuthorizationModelOperationalError,
  isObjectId,
  sameIdOrValue,
  sameObjectId,
  sha256Hex,
} from 'src/models/authorization-model-support';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { isTransitionalPageStatus, STATUSES } from 'src/models/page-visibility';
import { acquirePageWriteSite, PageWriteBoundaryError } from 'src/models/page-write-site';
import {
  loadRawPageVersionEvidence,
  loadRawPageVersionEvidenceMany,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
} from 'src/service/page-authorization-evaluator';
import { createLogger } from 'src/util/logger';
import type { HierarchyFinalResolver, LeaseRenewer, PointerFinalResolver } from './authorization-operation-types';

/**
 * A Page-only authorization transition: a marker on the Page that says which operation is changing its
 * pointer, lifecycle or path, plus the writes that move the Page under that marker and release it.
 *
 * Everything here is Page-local. The marker carries an immutable fence — a hash of the operation's rule
 * and of the Page's own state before the marker was placed — and the Page's `accessGeneration` moves
 * N → N + 1 when the marker is installed and N + 1 → N + 2 when it is released, each in the same literal
 * `$set`. Writes under the marker do not touch the generation. A write or a clear names the marker's
 * operation id, fence and generation in its filter, so a holder that lost its lease, or an operation that
 * never owned the marker, matches nothing.
 *
 * The lease is not part of the marker: it decides who may drive the operation, the marker decides who may
 * write the Page. Nothing here reads or renews a lease; the caller hands in a `renew` check that runs
 * immediately before each write.
 */

const setWriter = acquirePageWriteSite('service/page-access/page-transition.ts#setPageAccessTransition');
const writeUnderWriter = acquirePageWriteSite('service/page-access/page-transition.ts#writePageUnderAccessTransition');
const clearWriter = acquirePageWriteSite('service/page-access/page-transition.ts#clearPageAccessTransition');

/**
 * A driver failure of a Page write becomes the redacted operational error: the driver's message, filter and
 * ids never reach a caller. A boundary refusal (a write outside the site's profile) is a programming error
 * and stays visible as itself.
 */
async function pageWrite<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof PageWriteBoundaryError || err instanceof AuthorizationModelError) throw err;
    throw new AuthorizationModelOperationalError('page');
  }
}

/** How many times marker installation re-reads the Page after its source changed under it: 8 re-derivations, stopping on the 9th miss. */
export const PAGE_TRANSITION_MARKER_ATTEMPTS = 9;

export type PageTransitionKind = 'pointer' | 'lifecycle' | 'hierarchy' | 'visibility';

/** A marker's identity: the fence and the Page-local source it was derived from. */
export type AccessFence = Readonly<{ fence: string; sourceDigestInputs: PageTransitionSourceDigestInputs }>;

/** The Page fields an operation of each kind writes; everything else is preserved under the marker. */
export const PAGE_TRANSITION_OVERWRITES = {
  pointer: ['effectiveAccessPolicyId', 'authorizationPath'],
  lifecycle: ['status'],
  hierarchy: ['path', 'status', 'effectiveAccessPolicyId', 'authorizationPath'],
  // A legacy visibility change: the Page's own grant and its whole listed-user array, nothing else.
  visibility: ['grant', 'grantedUsers'],
} as const satisfies Record<PageTransitionKind, readonly string[]>;

/** The values an operation writes to a Page. Only the kind's own fields may be present. */
export type PageTransitionFinal = {
  effectiveAccessPolicyId?: Types.ObjectId | null;
  authorizationPath?: string | null;
  status?: string | null;
  path?: string;
  grant?: number | null;
  grantedUsers?: readonly Types.ObjectId[];
};

export class PageTransitionInputError extends Error {
  readonly code = 'page-transition-input';

  constructor() {
    super('page transition input is invalid');
    this.name = 'PageTransitionInputError';
  }
}

// ---------------------------------------------------------------------------------------------
// Fence
// ---------------------------------------------------------------------------------------------

/** A stable JSON shape: keys sorted, ObjectIds as lowercase hex, dates as ISO strings. Raw presence stays visible. */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (isObjectId(value)) return objectIdHex(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) out[key] = canonicalize(record[key]);
  }
  return out;
}

export interface FenceInput {
  operationId: Types.ObjectId;
  kind: string;
  /** Digest of what the operation is (kind of operation, region, anchor, rule) — never of the pointer values it will write. */
  targetDigest: string;
  pageId: Types.ObjectId;
  sourceDigestInputs: PageTransitionSourceDigestInputs;
}

/**
 * The Page-local fence: SHA-256 over the operation's rule and this one Page's pre-marker state. Two Pages
 * of one operation get different fences, and the same Page in a different state gets a different fence.
 * `redirectTo` is not part of it: it is pinned to null-or-absent by every predicate instead.
 */
export function computeFence(input: FenceInput): string {
  const payload = canonicalize({
    operationId: input.operationId,
    kind: input.kind,
    targetDigest: input.targetDigest,
    pageId: input.pageId,
    source: input.sourceDigestInputs,
  });
  return sha256Hex(JSON.stringify(payload));
}

/**
 * Whether a marker is the one an operation of `kind` and rule `targetDigest` placed on this Page: its stored fence is
 * what its stored source inputs and that rule produce, and it names that kind. The kind is required and compared
 * here because the fence alone cannot say it: it is hashed from the marker's own kind, so a marker of another
 * kind matches itself, while every write and clear picks the fields it touches from the kind the caller passes.
 */
export function markerFenceMatches(marker: PageAccessTransition, input: { kind: PageTransitionKind; targetDigest: string; pageId: Types.ObjectId }): boolean {
  return (
    marker.kind === input.kind &&
    computeFence({
      operationId: marker.operationId,
      kind: marker.kind,
      targetDigest: input.targetDigest,
      pageId: input.pageId,
      sourceDigestInputs: marker.sourceDigestInputs,
    }) === marker.fence
  );
}

/**
 * Whether a marker read from a Page is the one `operationId` placed. A fence is computed from the marker's own
 * operation id, so it cannot tell an operation's marker from another operation's marker of the same kind and
 * rule. Anything that finds a Page by enumeration and reads it again must check this after the read, before it
 * writes or releases: the Page may have been released and taken by another operation in between.
 */
export function markerOwnedBy(marker: PageAccessTransition | null | undefined, operationId: Types.ObjectId): marker is PageAccessTransition {
  return !!marker && sameObjectId(marker.operationId, operationId);
}

/** A Page's current Page-local state as marker source inputs: what a marker placed on it now would seal. */
export const sourceDigestInputsOf = (evidence: PageVersionEvidence): PageTransitionSourceDigestInputs => sourceFromEvidence(evidence);

function sourceFromEvidence(evidence: PageVersionEvidence): PageTransitionSourceDigestInputs {
  const generation = evidence.raw.accessGeneration;
  return {
    sourceGeneration: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    effectiveAccessPolicyId: evidence.raw.effectiveAccessPolicyId,
    path: evidence.path,
    status: evidence.raw.status as RawFieldEvidence<string | null>,
    creator: evidence.raw.creator,
    grant: evidence.raw.grant as RawFieldEvidence<number | null>,
    grantedUsers: evidence.raw.grantedUsers,
  };
}

const present = <T>(value: T): RawFieldEvidence<T> => ({ present: true, value });

/**
 * The marker for a Page that is inserted INTO a pending region. The Page does not exist yet, so its
 * pre-marker state is the empty one — source generation 0 — and every insert value is recorded as present.
 * This is the only constructor of such a marker: the caller cannot leave a field out or hash on its own.
 * The row is inserted at generation 1, the same generation a marker installed on an existing Page reaches.
 */
export function buildCreationMarker(input: {
  operationId: Types.ObjectId;
  kind: PageTransitionKind;
  targetDigest: string;
  pageId: Types.ObjectId;
  insert: {
    effectiveAccessPolicyId: Types.ObjectId | null;
    path: string;
    status: string | null;
    creator: Types.ObjectId | null;
    grant: number | null;
    grantedUsers: readonly Types.ObjectId[];
  };
}): AccessFence {
  const sourceDigestInputs: PageTransitionSourceDigestInputs = {
    sourceGeneration: 0,
    effectiveAccessPolicyId: present(input.insert.effectiveAccessPolicyId),
    path: input.insert.path,
    status: present(input.insert.status),
    creator: present(input.insert.creator),
    grant: present(input.insert.grant),
    grantedUsers: present([...input.insert.grantedUsers]),
  };
  return Object.freeze({
    fence: computeFence({ operationId: input.operationId, kind: input.kind, targetDigest: input.targetDigest, pageId: input.pageId, sourceDigestInputs }),
    sourceDigestInputs,
  });
}

// ---------------------------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------------------------

/** Generation 0 is `0` or a missing field; a field that is present and null is neither and never matches. */
const generationPredicate = (generation: number): Record<string, unknown> =>
  generation === 0 ? { $or: [{ accessGeneration: 0 }, { accessGeneration: { $exists: false } }] } : { accessGeneration: generation };

type SourceField = 'effectiveAccessPolicyId' | 'path' | 'status' | 'creator' | 'grant' | 'grantedUsers';

/** The exact predicate of one source field. A stored-order array is matched whole; an absent array as absent. */
function sourceFieldPredicate(source: PageTransitionSourceDigestInputs, field: SourceField): Record<string, unknown> {
  switch (field) {
    case 'path':
      return { path: source.path };
    case 'grantedUsers':
      return source.grantedUsers.present ? { grantedUsers: [...source.grantedUsers.value] } : { grantedUsers: { $exists: false } };
    default:
      return { [field]: nullOrValue(source[field] as RawFieldEvidence<unknown>) };
  }
}

const SOURCE_FIELDS: readonly SourceField[] = ['effectiveAccessPolicyId', 'path', 'status', 'creator', 'grant', 'grantedUsers'];

/** Each source field's value with raw presence read as null-or-value, so the Page's current state and a marker's stored source compare by one rule. */
const fieldValuesOf = (inputs: PageTransitionSourceDigestInputs): Record<SourceField, unknown> => ({
  effectiveAccessPolicyId: nullOrValue(inputs.effectiveAccessPolicyId),
  path: inputs.path,
  status: nullOrValue(inputs.status),
  creator: nullOrValue(inputs.creator),
  grant: nullOrValue(inputs.grant),
  grantedUsers: inputs.grantedUsers.present ? inputs.grantedUsers.value : null,
});

type FinalField = 'effectiveAccessPolicyId' | 'path' | 'status' | 'grant' | 'grantedUsers';

/** A final value as a predicate; an array is matched whole, in the order the operation writes it. */
const finalFieldPredicate = (field: FinalField, value: unknown): Record<string, unknown> => ({
  [field]: value === undefined ? null : Array.isArray(value) ? [...value] : value,
});

/**
 * Whether a source field is one the kind writes and the caller has a final value for. `creator` is never
 * written by any kind, and `grant` / `grantedUsers` belong to the visibility kind alone: every other kind keeps
 * them pinned to their source.
 */
const isOwnedField = (kind: PageTransitionKind, field: SourceField, final: PageTransitionFinal | null): boolean =>
  final !== null && field !== 'creator' && (PAGE_TRANSITION_OVERWRITES[kind] as readonly string[]).includes(field) && field in final;

/**
 * The filter of a write or a clear under a marker: the marker's identity (operation id, fence and kind) and
 * generation, the real-Page condition, and per source field either the source value or — for a field this kind overwrites and the
 * caller has final values for — either the source or the final value, so a replay of a write that already
 * landed still matches.
 */
function underMarkerFilter(
  pageId: Types.ObjectId,
  marker: PageAccessTransition,
  kind: PageTransitionKind,
  final: PageTransitionFinal | null,
  mode: 'source-or-final' | 'final' | 'source',
): Record<string, unknown> {
  const source = marker.sourceDigestInputs;
  const overwritten = new Set<string>(PAGE_TRANSITION_OVERWRITES[kind]);
  const clauses: Record<string, unknown>[] = [];
  for (const field of SOURCE_FIELDS) {
    const sourceClause = sourceFieldPredicate(source, field);
    const owned = isOwnedField(kind, field, final);
    if (mode === 'source' || !owned || final === null) {
      clauses.push(sourceClause);
    } else if (mode === 'final') {
      clauses.push(finalFieldPredicate(field as FinalField, final[field as keyof PageTransitionFinal]));
    } else {
      clauses.push({
        $or: [sourceClause, finalFieldPredicate(field as FinalField, final[field as keyof PageTransitionFinal])],
      });
    }
  }
  // The source inputs do not record the authorization path, so only a comparison against final values can pin it.
  if (mode === 'final' && final !== null && overwritten.has('authorizationPath') && 'authorizationPath' in final) {
    clauses.push({ authorizationPath: final.authorizationPath ?? null });
  }
  return {
    _id: pageId,
    'accessPolicyTransition.operationId': marker.operationId,
    'accessPolicyTransition.fence': marker.fence,
    'accessPolicyTransition.kind': kind,
    accessGeneration: source.sourceGeneration + 1,
    redirectTo: null,
    $and: clauses,
  };
}

/**
 * The statuses an operation may leave a Page at: the settled ones. A transitional status belongs to a path-moving
 * command and is released by it, so no lifecycle or hierarchy operation ends there. Anything else would be cast by
 * the Page schema into a string that no reader knows.
 */
const SETTLED_PAGE_STATUSES: ReadonlySet<string> = new Set(STATUSES.filter((status) => !isTransitionalPageStatus(status)));

const isSettledFinalStatus = (status: unknown): boolean => status === null || (typeof status === 'string' && SETTLED_PAGE_STATUSES.has(status));

function assertFinalWithinKind(kind: PageTransitionKind, final: PageTransitionFinal): void {
  const allowed = new Set<string>(PAGE_TRANSITION_OVERWRITES[kind]);
  for (const key of Object.keys(final)) {
    if (!allowed.has(key)) throw new PageTransitionInputError();
  }
  if (final.status !== undefined && !isSettledFinalStatus(final.status)) throw new PageTransitionInputError();
}

/**
 * The filter a repair write under a marker is pinned to: the marker's identity (operation id, fence, kind) and its
 * generation N + 1, the real-Page condition, every field the kind does not overwrite at its sealed source, and every
 * field it does overwrite at exactly the raw presence and value the repair observed. A Page that moved after the read
 * matches nothing; nothing here pins a field by an object fingerprint of its own.
 */
export function buildRepairTransitionPredicate(input: {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  kind: PageTransitionKind;
  observed: PageVersionEvidence;
}): Record<string, unknown> {
  const overwritten = new Set<string>(PAGE_TRANSITION_OVERWRITES[input.kind]);
  const clauses: Record<string, unknown>[] = [];
  for (const field of SOURCE_FIELDS) {
    if (overwritten.has(field)) continue;
    clauses.push(sourceFieldPredicate(input.marker.sourceDigestInputs, field));
  }
  const raw = input.observed.raw as Record<string, RawFieldEvidence<unknown>>;
  for (const field of PAGE_TRANSITION_OVERWRITES[input.kind]) {
    const evidence = raw[field];
    if (!evidence) continue;
    clauses.push(evidence.present ? { [field]: Array.isArray(evidence.value) ? [...evidence.value] : evidence.value } : { [field]: { $exists: false } });
  }
  return {
    _id: input.pageId,
    'accessPolicyTransition.operationId': input.marker.operationId,
    'accessPolicyTransition.fence': input.marker.fence,
    'accessPolicyTransition.kind': input.kind,
    accessGeneration: input.marker.sourceDigestInputs.sourceGeneration + 1,
    redirectTo: null,
    $and: clauses,
  };
}

// ---------------------------------------------------------------------------------------------
// Installing the marker
// ---------------------------------------------------------------------------------------------

export interface SetPageAccessTransitionInput {
  operationId: Types.ObjectId;
  kind: PageTransitionKind;
  targetDigest: string;
  pageId: Types.ObjectId;
}

export type SetPageAccessTransitionResult =
  | { kind: 'set'; fence: AccessFence; generation: number; replay: boolean }
  /** Another authorization marker, or a history transition, holds the Page. */
  | { kind: 'busy'; heldBy: { operationId: Types.ObjectId } | 'history' }
  /** The Page is a redirect stub: no marker is placed on it. */
  | { kind: 'redirect-stub' }
  | { kind: 'missing' }
  | { kind: 'malformed' }
  /** The Page's source kept changing under the install: nine misses in a row. */
  | { kind: 'source-mismatch-exhausted' };

/** The one conditional write that installs a marker over `source`, shared by the single and the batch install. */
function markerInstallWrite(input: SetPageAccessTransitionInput, source: PageTransitionSourceDigestInputs) {
  const fence = computeFence({
    operationId: input.operationId,
    kind: input.kind,
    targetDigest: input.targetDigest,
    pageId: input.pageId,
    sourceDigestInputs: source,
  });
  return {
    fence: { fence, sourceDigestInputs: source } satisfies AccessFence,
    filter: {
      _id: input.pageId,
      redirectTo: null,
      accessPolicyTransition: null,
      historyTransition: null,
      ...generationPredicate(source.sourceGeneration),
      $and: SOURCE_FIELDS.map((field) => sourceFieldPredicate(source, field)),
    } as Record<string, unknown>,
    update: {
      $set: {
        accessPolicyTransition: { operationId: input.operationId, kind: input.kind, fence, sourceDigestInputs: source },
        accessGeneration: source.sourceGeneration + 1,
      },
    },
  };
}

/** Whether the marker a Page carries is the install of this operation, already landed at N + 1. */
const isInstalledMarker = (evidence: PageVersionEvidence, held: PageAccessTransition, input: SetPageAccessTransitionInput): boolean =>
  held.operationId.equals(input.operationId) &&
  markerFenceMatches(held, { kind: input.kind, targetDigest: input.targetDigest, pageId: input.pageId }) &&
  evidence.accessGeneration === held.sourceDigestInputs.sourceGeneration + 1;

/**
 * Install the marker on one Page, deriving its fence from the Page's own current state. The install is
 * one conditional write that also moves the generation N → N + 1. If the Page changed between the read
 * and the write the write matches nothing, the Page is read again from the primary and the fence derived
 * anew, up to nine attempts. A replay of an install that already landed reads back the same marker and is
 * reported as such without touching the generation again.
 */
export async function setPageAccessTransition(crowi: Crowi, input: SetPageAccessTransitionInput): Promise<SetPageAccessTransitionResult> {
  for (let attempt = 1; attempt <= PAGE_TRANSITION_MARKER_ATTEMPTS; attempt++) {
    let evidence: PageVersionEvidence | null;
    try {
      evidence = await loadRawPageVersionEvidence(crowi, input.pageId);
    } catch (err) {
      if (err instanceof PageEvidenceMalformedError) return { kind: 'malformed' };
      throw err;
    }
    if (!evidence) return { kind: 'missing' };

    const held = evidence.accessPolicyTransition;
    if (held) {
      return isInstalledMarker(evidence, held, input)
        ? { kind: 'set', fence: { fence: held.fence, sourceDigestInputs: held.sourceDigestInputs }, generation: evidence.accessGeneration, replay: true }
        : { kind: 'busy', heldBy: { operationId: held.operationId } };
    }
    if (evidence.historyTransition != null) return { kind: 'busy', heldBy: 'history' };
    if (evidence.redirectTo !== null) return { kind: 'redirect-stub' };

    const { fence, filter, update } = markerInstallWrite(input, sourceFromEvidence(evidence));
    const write = await pageWrite(() => setWriter.updateOne(crowi, filter, update));
    if (write.matchedCount === 1) {
      return { kind: 'set', fence, generation: fence.sourceDigestInputs.sourceGeneration + 1, replay: false };
    }
  }
  return { kind: 'source-mismatch-exhausted' };
}

/**
 * Install a visibility marker from the source the operation fixed when it was accepted, never from a fresh read: one
 * conditional write pinned to that source (every field, the stored-order listed-user array and the generation), a
 * real Page, both transitions null and a seeded content pointer (W-3b). A Page whose source moved since — another
 * link claim changed its array, say — matches nothing and is reported as `source-moved`: this operation cannot
 * proceed on it, and the caller starts a new one from the current source. A replay of an install that already
 * landed reads back the same marker.
 */
export async function setPageAccessTransitionFromSource(
  crowi: Crowi,
  input: SetPageAccessTransitionInput & { source: PageTransitionSourceDigestInputs },
): Promise<SetPageAccessTransitionResult | { kind: 'source-moved' }> {
  const source = input.source;
  const fence = computeFence({
    operationId: input.operationId,
    kind: input.kind,
    targetDigest: input.targetDigest,
    pageId: input.pageId,
    sourceDigestInputs: source,
  });
  const filter: Record<string, unknown> = {
    _id: input.pageId,
    redirectTo: null,
    accessPolicyTransition: null,
    historyTransition: null,
    revision: { $type: 'objectId' },
    ...generationPredicate(source.sourceGeneration),
    $and: SOURCE_FIELDS.map((field) => sourceFieldPredicate(source, field)),
  };
  const write = await pageWrite(() =>
    setWriter.updateOne(crowi, filter, {
      $set: {
        accessPolicyTransition: { operationId: input.operationId, kind: input.kind, fence, sourceDigestInputs: source },
        accessGeneration: source.sourceGeneration + 1,
      },
    }),
  );
  if (write.matchedCount === 1) return { kind: 'set', fence: { fence, sourceDigestInputs: source }, generation: source.sourceGeneration + 1, replay: false };

  let evidence: PageVersionEvidence | null;
  try {
    evidence = await loadRawPageVersionEvidence(crowi, input.pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { kind: 'malformed' };
    throw err;
  }
  if (!evidence) return { kind: 'missing' };
  const held = evidence.accessPolicyTransition;
  if (held) {
    const replay = held.operationId.equals(input.operationId) && held.fence === fence && evidence.accessGeneration === source.sourceGeneration + 1;
    return replay
      ? { kind: 'set', fence: { fence, sourceDigestInputs: source }, generation: evidence.accessGeneration, replay: true }
      : { kind: 'busy', heldBy: { operationId: held.operationId } };
  }
  if (evidence.historyTransition != null) return { kind: 'busy', heldBy: 'history' };
  if (evidence.redirectTo !== null) return { kind: 'redirect-stub' };
  return { kind: 'source-moved' };
}

// ---------------------------------------------------------------------------------------------
// Writing under the marker, and releasing it
// ---------------------------------------------------------------------------------------------

export interface WriteUnderAccessTransitionInput {
  pageId: Types.ObjectId;
  /** The marker as stored on the Page. */
  marker: PageAccessTransition;
  /** The operation's rule digest, to check the marker's fence before anything is written. */
  targetDigest: string;
  kind: PageTransitionKind;
  final: PageTransitionFinal;
  renew: LeaseRenewer;
}

export type WriteUnderAccessTransitionResult =
  | { kind: 'written' }
  /** The filter matched nothing: the Page is already at the final state, or moved to something the caller must classify. */
  | { kind: 'zero-match' }
  | { kind: 'lease-lost' }
  | { kind: 'marker-conflict' };

/** The conditional write of a marked Page's finals, shared by the single and the batch write. */
function finalWrite(input: { pageId: Types.ObjectId; marker: PageAccessTransition; kind: PageTransitionKind; final: PageTransitionFinal }) {
  const set: Record<string, unknown> = {};
  for (const key of PAGE_TRANSITION_OVERWRITES[input.kind]) {
    if (key in input.final) set[key] = input.final[key as keyof PageTransitionFinal] ?? null;
  }
  if (Object.keys(set).length === 0) throw new PageTransitionInputError();
  return { filter: underMarkerFilter(input.pageId, input.marker, input.kind, input.final, 'source-or-final'), update: { $set: set } };
}

/**
 * Move a Page to the operation's final values while the marker holds it. The lease is renewed
 * immediately before; a lost lease means no write. The filter pins the marker, the generation N + 1, the
 * real-Page condition, the source of every preserved field and, for each field the kind overwrites, the
 * source or the final value. The generation is not advanced and `redirectTo` is never written.
 */
export async function writePageUnderAccessTransition(crowi: Crowi, input: WriteUnderAccessTransitionInput): Promise<WriteUnderAccessTransitionResult> {
  assertFinalWithinKind(input.kind, input.final);
  if (!markerFenceMatches(input.marker, { kind: input.kind, targetDigest: input.targetDigest, pageId: input.pageId })) return { kind: 'marker-conflict' };
  if ((await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };

  const { filter, update } = finalWrite(input);
  const write = await pageWrite(() => writeUnderWriter.updateOne(crowi, filter, update));
  return write.matchedCount === 1 ? { kind: 'written' } : { kind: 'zero-match' };
}

export interface ClearPageAccessTransitionInput {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  targetDigest: string;
  kind: PageTransitionKind;
  /**
   * `applied`: the Page must be at the operation's final values (the caller has durably latched that the
   * whole region got there). `never-applied`: the Page must still hold every source value.
   */
  mode: 'applied' | 'never-applied';
  final?: PageTransitionFinal;
  /** Present when a lease-holder releases the marker; a repair of a finished operation has none. */
  renew?: LeaseRenewer;
}

export type ClearPageAccessTransitionResult = { kind: 'cleared' } | { kind: 'zero-match' } | { kind: 'lease-lost' } | { kind: 'marker-conflict' };

/** The conditional write that releases a marker, shared by the single and the batch release. */
const markerClearWrite = (input: {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  kind: PageTransitionKind;
  mode: 'applied' | 'never-applied';
  final?: PageTransitionFinal;
}) => ({
  filter: underMarkerFilter(input.pageId, input.marker, input.kind, input.final ?? null, input.mode === 'applied' ? 'final' : 'source'),
  update: { $set: { accessPolicyTransition: null, accessGeneration: input.marker.sourceDigestInputs.sourceGeneration + 2 } },
});

/**
 * Release the marker and move the generation N + 1 → N + 2 in one literal `$set`. The filter demands the
 * marker's identity and generation, the real-Page condition, and either the final values (`applied`) or
 * the untouched source (`never-applied`), so a clear that races ahead of the write it depends on, or comes
 * from a holder that never latched, matches nothing. A clear that already happened matches nothing too, and
 * is safe to repeat.
 */
export async function clearPageAccessTransition(crowi: Crowi, input: ClearPageAccessTransitionInput): Promise<ClearPageAccessTransitionResult> {
  if (input.mode === 'applied' && !input.final) throw new PageTransitionInputError();
  if (input.final) assertFinalWithinKind(input.kind, input.final);
  if (!markerFenceMatches(input.marker, { kind: input.kind, targetDigest: input.targetDigest, pageId: input.pageId })) return { kind: 'marker-conflict' };
  if (input.renew && (await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };

  const { filter, update } = markerClearWrite(input);
  const write = await pageWrite(() => clearWriter.updateOne(crowi, filter, update));
  return write.matchedCount === 1 ? { kind: 'cleared' } : { kind: 'zero-match' };
}

/**
 * What a release at the fixed final pins, as clauses a marker-pinned history command adds to its own CAS: the same
 * predicate `clearPageAccessTransition` uses for an applied release, so a release that also records a history entry
 * is exactly as strict as one that records none.
 */
export function appliedReleaseExpected(
  pageId: Types.ObjectId,
  marker: PageAccessTransition,
  kind: PageTransitionKind,
  final: PageTransitionFinal,
): Record<string, unknown> {
  assertFinalWithinKind(kind, final);
  const { _id: _pageId, ...expected } = underMarkerFilter(pageId, marker, kind, final, 'final');
  return expected;
}

// ---------------------------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------------------------

/** How one `bulkWrite` of conditional updates ended: `some` matched fewer than were sent, `threw` leaves every one unknown. */
export type PageBatchSend = 'all' | 'some' | 'threw';

/**
 * Send one unordered batch. A `bulkWrite` answers no per-element match count and a failure says nothing about what
 * landed, so anything but a full match is judged by reading the Pages again. Only the error's name is logged.
 */
export async function sendPageBatch(size: number, run: () => Promise<{ matchedCount: number }>): Promise<PageBatchSend> {
  try {
    return (await run()).matchedCount === size ? 'all' : 'some';
  } catch (err) {
    if (err instanceof PageWriteBoundaryError) throw err;
    createLogger('crowi:authorization:page-transition').warn('a bulk page write failed', { errorName: err instanceof Error ? err.name : 'unknown' });
    return 'threw';
  }
}

export type SetPageAccessTransitionsBatchResult =
  | { kind: 'done'; placed: number }
  /** Another operation or a history move holds a member: every member before it is marked, none after it. */
  | { kind: 'busy'; pageId: Types.ObjectId }
  | { kind: 'malformed'; pageId: Types.ObjectId }
  | { kind: 'source-mismatch-exhausted'; pageId: Types.ObjectId }
  /** The write failed twice: what landed is left for a resume to read. */
  | { kind: 'pending' }
  | { kind: 'lease-lost' };

/**
 * {@link setPageAccessTransition} for the `_id`-ordered members of one batch. A busy or malformed member stops at
 * itself: the members before it are marked, and the answer is the one that member alone would give. A member whose
 * source moved is read and derived again, up to the same nine attempts.
 */
export async function setPageAccessTransitionsBatch(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; kind: PageTransitionKind; targetDigest: string; pageIds: readonly Types.ObjectId[]; renew: LeaseRenewer },
): Promise<SetPageAccessTransitionsBatchResult> {
  let pending = input.pageIds;
  let placed = 0;
  let failures = 0;
  const sent = new Set<string>();
  let stopped: SetPageAccessTransitionsBatchResult | null = null;

  for (let attempt = 1; pending.length > 0; attempt++) {
    const entries = await loadRawPageVersionEvidenceMany(crowi, pending);
    const writes: { pageId: Types.ObjectId; write: ReturnType<typeof markerInstallWrite> }[] = [];
    for (const pageId of pending) {
      const entry = entries.get(String(pageId));
      if (entry?.kind === 'malformed') {
        stopped = { kind: 'malformed', pageId };
        break;
      }
      if (entry?.kind !== 'evidence') continue;
      const { evidence } = entry;
      const member = { operationId: input.operationId, kind: input.kind, targetDigest: input.targetDigest, pageId };
      const held = evidence.accessPolicyTransition;
      if (held) {
        if (!isInstalledMarker(evidence, held, member)) {
          stopped = { kind: 'busy', pageId };
          break;
        }
        if (sent.delete(String(pageId))) placed += 1;
        continue;
      }
      if (evidence.historyTransition != null) {
        stopped = { kind: 'busy', pageId };
        break;
      }
      if (evidence.redirectTo !== null) continue;
      writes.push({ pageId, write: markerInstallWrite(member, sourceFromEvidence(evidence)) });
    }
    if (writes.length === 0) break;
    if (attempt > PAGE_TRANSITION_MARKER_ATTEMPTS) return { kind: 'source-mismatch-exhausted', pageId: writes[0].pageId };
    if ((await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };
    const outcome = await sendPageBatch(writes.length, () =>
      setWriter.bulkUpdateOne(
        crowi,
        writes.map(({ write }) => write),
      ),
    );
    if (outcome === 'all') {
      placed += writes.length;
      break;
    }
    if (outcome === 'threw' && ++failures > 1) return { kind: 'pending' };
    pending = writes.map((write) => write.pageId);
    for (const pageId of pending) sent.add(String(pageId));
  }
  return stopped ?? { kind: 'done', placed };
}

export interface MarkedPageWrite {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  final: PageTransitionFinal;
}

export type WritePagesUnderAccessTransitionBatchResult =
  | { kind: 'written' }
  /** A member's marker or values are no longer what the write needs. */
  | { kind: 'mismatch'; pageId: Types.ObjectId }
  | { kind: 'pending' }
  | { kind: 'lease-lost' };

/** {@link writePageUnderAccessTransition} for one batch. A member that did not land is sent once more. */
export async function writePagesUnderAccessTransitionBatch(
  crowi: Crowi,
  input: { kind: PageTransitionKind; targetDigest: string; pages: readonly MarkedPageWrite[]; renew: LeaseRenewer },
): Promise<WritePagesUnderAccessTransitionBatchResult> {
  for (const page of input.pages) {
    assertFinalWithinKind(input.kind, page.final);
    if (!markerFenceMatches(page.marker, { kind: input.kind, targetDigest: input.targetDigest, pageId: page.pageId })) {
      return { kind: 'mismatch', pageId: page.pageId };
    }
  }
  let pending = input.pages;
  let failures = 0;
  for (let attempt = 1; pending.length > 0; attempt++) {
    if ((await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };
    const outcome = await sendPageBatch(pending.length, () =>
      writeUnderWriter.bulkUpdateOne(
        crowi,
        pending.map((page) => finalWrite({ ...page, kind: input.kind })),
      ),
    );
    if (outcome === 'all') break;
    if (outcome === 'threw' && ++failures > 1) return { kind: 'pending' };

    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      pending.map((page) => page.pageId),
    );
    const unwritten: MarkedPageWrite[] = [];
    for (const page of pending) {
      const entry = entries.get(String(page.pageId));
      const held = entry?.kind === 'evidence' ? entry.evidence.accessPolicyTransition : null;
      if (entry?.kind !== 'evidence' || !markerOwnedBy(held, page.marker.operationId) || held.fence !== page.marker.fence) {
        return { kind: 'mismatch', pageId: page.pageId };
      }
      const state = classifyMarkedPage(entry.evidence, page.marker, input.kind, page.final);
      if (state === 'diverged') return { kind: 'mismatch', pageId: page.pageId };
      if (state === 'source') unwritten.push(page);
    }
    // A resend that threw says nothing about the Pages, so it waits for a resume instead of asking for recovery.
    if (unwritten.length > 0 && attempt >= 2) return outcome === 'threw' ? { kind: 'pending' } : { kind: 'mismatch', pageId: unwritten[0].pageId };
    pending = unwritten;
  }
  return { kind: 'written' };
}

export interface MarkedPageClear {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  /** Required in `applied` mode. */
  final?: PageTransitionFinal;
}

/** Where the Pages of a release that did not fully land stand. */
export interface ReleaseStates<T extends MarkedPageClear> {
  /** Still under this operation's marker at the values the release needs: worth sending again. */
  remaining: T[];
  /** A Page under this operation's marker that the release can never match. */
  mismatched: Types.ObjectId | null;
}

/** Read the Pages of a release again. One that no longer carries this operation's marker has been released. */
export async function readReleaseStates<T extends MarkedPageClear>(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; kind: PageTransitionKind; mode: 'applied' | 'never-applied'; pages: readonly T[] },
): Promise<ReleaseStates<T>> {
  const entries = await loadRawPageVersionEvidenceMany(
    crowi,
    input.pages.map((page) => page.pageId),
  );
  const wanted = input.mode === 'applied' ? 'final' : 'source';
  const states: ReleaseStates<T> = { remaining: [], mismatched: null };
  for (const page of input.pages) {
    const entry = entries.get(String(page.pageId));
    if (entry?.kind === 'missing') continue;
    if (entry?.kind !== 'evidence') {
      states.mismatched ??= page.pageId;
      continue;
    }
    const held = entry.evidence.accessPolicyTransition;
    if (!markerOwnedBy(held, input.operationId)) continue;
    if (held.fence === page.marker.fence && classifyMarkedPage(entry.evidence, page.marker, input.kind, page.final ?? null) === wanted) {
      states.remaining.push(page);
    } else {
      states.mismatched ??= page.pageId;
    }
  }
  return states;
}

export type ClearPageAccessTransitionsBatchResult<T extends MarkedPageClear> =
  | ({ kind: 'attempted'; threw: boolean } & ReleaseStates<T>)
  | { kind: 'lease-lost' };

/** {@link clearPageAccessTransition} for one batch, sent once: the caller decides how often to send what remains. */
export async function clearPageAccessTransitionsBatch<T extends MarkedPageClear>(
  crowi: Crowi,
  input: {
    operationId: Types.ObjectId;
    kind: PageTransitionKind;
    targetDigest: string;
    mode: 'applied' | 'never-applied';
    pages: readonly T[];
    renew: LeaseRenewer;
  },
): Promise<ClearPageAccessTransitionsBatchResult<T>> {
  for (const page of input.pages) {
    if (input.mode === 'applied' && !page.final) throw new PageTransitionInputError();
    if (page.final) assertFinalWithinKind(input.kind, page.final);
    if (!markerFenceMatches(page.marker, { kind: input.kind, targetDigest: input.targetDigest, pageId: page.pageId })) {
      return { kind: 'attempted', threw: false, remaining: [], mismatched: page.pageId };
    }
  }
  if (input.pages.length === 0) return { kind: 'attempted', threw: false, remaining: [], mismatched: null };
  if ((await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };
  const outcome = await sendPageBatch(input.pages.length, () =>
    clearWriter.bulkUpdateOne(
      crowi,
      input.pages.map((page) => markerClearWrite({ ...page, kind: input.kind, mode: input.mode })),
    ),
  );
  if (outcome === 'all') return { kind: 'attempted', threw: false, remaining: [], mismatched: null };
  return { kind: 'attempted', threw: outcome === 'threw', ...(await readReleaseStates(crowi, input)) };
}

// ---------------------------------------------------------------------------------------------
// The transition intent
// ---------------------------------------------------------------------------------------------

/** What an operation's intent fixes about a Page transition; the final pointer values are never in it. */
export interface PageTransitionIntent {
  kind: PageTransitionKind;
  targetDigest: string;
  /** Lifecycle: the status every Page ends at. */
  status?: string | null;
  /** Visibility: the grant and the whole listed-user array the one Page ends at, fixed when the operation was accepted. */
  target?: { grant: number; grantedUsers: readonly Types.ObjectId[] };
  region: { kind: 'pages'; pageIds: readonly string[] } | { kind: 'path-prefix'; prefix: string; prefixes?: readonly string[] };
}

/** Read the transition part of an operation intent; null when it is missing or malformed. */
export function readPageTransitionIntent(operation: { intent: unknown }): PageTransitionIntent | null {
  const intent = operation.intent as { transition?: Record<string, unknown> } | null;
  const transition = intent?.transition;
  if (!transition || typeof transition !== 'object') return null;
  const kind = transition.kind;
  if (kind !== 'pointer' && kind !== 'lifecycle' && kind !== 'hierarchy' && kind !== 'visibility') return null;
  if (typeof transition.targetDigest !== 'string' || transition.targetDigest.length === 0) return null;
  // The fixed lifecycle status is validated here, before any marker or Page write: a value the Page schema would
  // cast into a status nobody reads must end the operation as an invalid intent, not become the Page's status.
  if (kind === 'lifecycle' && !isSettledFinalStatus(transition.status)) return null;
  const region = transition.region as Record<string, unknown> | undefined;
  if (!region) return null;
  let target: PageTransitionIntent['target'];
  if (kind === 'visibility') {
    const raw = transition.target as { grant?: unknown; grantedUsers?: unknown } | undefined;
    if (!raw || typeof raw.grant !== 'number' || ![1, 2, 3, 4].includes(raw.grant)) return null;
    if (!Array.isArray(raw.grantedUsers) || !raw.grantedUsers.every(isObjectId)) return null;
    target = { grant: raw.grant, grantedUsers: raw.grantedUsers as Types.ObjectId[] };
  }
  const common: Pick<PageTransitionIntent, 'kind' | 'targetDigest' | 'status' | 'target'> = {
    kind,
    targetDigest: transition.targetDigest,
    ...(kind === 'lifecycle' ? { status: transition.status as string | null } : {}),
    ...(target ? { target } : {}),
  };
  if (region.kind === 'pages') {
    const pageIds = region.pageIds;
    if (!Array.isArray(pageIds) || pageIds.length === 0 || !pageIds.every(isLowercaseObjectIdHex)) return null;
    return { ...common, region: { kind: 'pages', pageIds: pageIds as string[] } };
  }
  if (region.kind === 'path-prefix' && typeof region.prefix === 'string' && region.prefix.startsWith('/')) {
    const prefixes = region.prefixes;
    if (prefixes === undefined) return { ...common, region: { kind: 'path-prefix', prefix: region.prefix } };
    if (!Array.isArray(prefixes) || prefixes.length === 0 || !prefixes.every((item) => typeof item === 'string' && item.startsWith('/'))) return null;
    return { ...common, region: { kind: 'path-prefix', prefix: region.prefix, prefixes: prefixes as string[] } };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Where a marked Page stands
// ---------------------------------------------------------------------------------------------

export interface ResolvedFinals {
  /** The values the Page ends at, or null when nothing can say (an unavailable resolver). */
  final: PageTransitionFinal | null;
  unavailable: boolean;
}

/**
 * The final values for one Page under an intent: the fixed status for a lifecycle operation, and for a
 * pointer or hierarchy operation what the registered resolver says for the Page's canonical path right now.
 * A resolver that cannot answer yields `unavailable`, and callers must not write, mark applied or repair.
 */
export async function resolveFinalForPage(
  crowi: Crowi,
  intent: PageTransitionIntent,
  page: { _id: Types.ObjectId; path: string },
  ports: { pointerFinalResolver: PointerFinalResolver; hierarchyFinalResolver: HierarchyFinalResolver },
): Promise<ResolvedFinals> {
  if (intent.kind === 'lifecycle') return { final: { status: intent.status ?? null }, unavailable: false };
  // A visibility change's final is the target fixed in its intent; nothing is resolved anew.
  if (intent.kind === 'visibility') {
    return intent.target
      ? { final: { grant: intent.target.grant, grantedUsers: [...intent.target.grantedUsers] }, unavailable: false }
      : { final: null, unavailable: true };
  }

  if (intent.kind === 'pointer') {
    const pointer = await ports.pointerFinalResolver(crowi, page);
    if ('kind' in pointer) return { final: null, unavailable: true };
    return { final: { effectiveAccessPolicyId: pointer.effectiveAccessPolicyId, authorizationPath: pointer.authorizationPath }, unavailable: false };
  }
  // A hierarchy operation moves the Page: the policy it ends under is the one governing the path it ends at,
  // so the pointer is resolved for that final path, never for the path the Page has before it moves.
  const hierarchy = await ports.hierarchyFinalResolver(crowi, page);
  if ('kind' in hierarchy) return { final: null, unavailable: true };
  const pointer = await ports.pointerFinalResolver(crowi, { _id: page._id, path: hierarchy.path });
  if ('kind' in pointer) return { final: null, unavailable: true };
  return {
    final: {
      path: hierarchy.path,
      status: hierarchy.status,
      effectiveAccessPolicyId: pointer.effectiveAccessPolicyId,
      authorizationPath: pointer.authorizationPath,
    },
    unavailable: false,
  };
}

export type PageTransitionState = 'source' | 'final' | 'diverged';

/** Whether every field the kind does not overwrite still holds the marker's sealed source value. */
export function preservedFieldsAtSource(evidence: PageVersionEvidence, marker: PageAccessTransition, kind: PageTransitionKind): boolean {
  const overwritten = new Set<string>(PAGE_TRANSITION_OVERWRITES[kind]);
  const current = fieldValuesOf(sourceFromEvidence(evidence));
  const source = fieldValuesOf(marker.sourceDigestInputs);
  for (const field of SOURCE_FIELDS) {
    if (overwritten.has(field)) continue;
    const a = current[field];
    const b = source[field];
    if (Array.isArray(a) || Array.isArray(b)) {
      if (
        !Array.isArray(a) ||
        !Array.isArray(b) ||
        a.length !== b.length ||
        !a.every((item, i) => sameObjectId(item as Types.ObjectId, b[i] as Types.ObjectId))
      )
        return false;
    } else if (!sameIdOrValue(a, b)) {
      return false;
    }
  }
  return true;
}

/** Whether a marked Page holds the final values (and the preserved source ones), still holds only its source values, or neither. */
export function classifyMarkedPage(
  evidence: PageVersionEvidence,
  marker: PageAccessTransition,
  kind: PageTransitionKind,
  final: PageTransitionFinal | null,
): PageTransitionState {
  const overwritten = new Set<string>(PAGE_TRANSITION_OVERWRITES[kind]);
  const currentByField = fieldValuesOf(sourceFromEvidence(evidence));
  const sourceByField = fieldValuesOf(marker.sourceDigestInputs);
  const equal = (a: unknown, b: unknown): boolean => {
    if (Array.isArray(a) || Array.isArray(b)) {
      return (
        Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameObjectId(item as Types.ObjectId, (b as Types.ObjectId[])[i]))
      );
    }
    return sameIdOrValue(a, b);
  };

  let allSource = true;
  let allFinal = final !== null;
  for (const field of SOURCE_FIELDS) {
    const current = currentByField[field];
    const isSource = equal(current, sourceByField[field]);
    if (!isSource) allSource = false;
    if (final !== null) {
      if (overwritten.has(field) && field in final && field !== 'creator') {
        const wanted = final[field as keyof PageTransitionFinal] ?? null;
        if (!equal(current, wanted)) allFinal = false;
      } else if (!isSource) {
        allFinal = false;
      }
    }
  }
  // The authorization path is not among the source inputs, so it can only be compared with a final value: a
  // Page whose policy pointer already equals the final but whose path does not is not at the final.
  if (final !== null && overwritten.has('authorizationPath') && 'authorizationPath' in final) {
    if (evidence.authorizationPath !== (final.authorizationPath ?? null)) allFinal = false;
  }
  // A Page whose source already equals the final (another operation got there first) is at the final:
  // the operation has nothing left to write there, and its clear must match the final predicate.
  if (allFinal) return 'final';
  return allSource ? 'source' : 'diverged';
}

// ---------------------------------------------------------------------------------------------
// Repairing a marker of a finished operation
// ---------------------------------------------------------------------------------------------

export type RepairTerminalPageTransitionResult =
  | { kind: 'cleared'; mode: 'never-applied' | 'applied' }
  /** The marker is not the one the operation's rule and the Page's stored source produce. */
  | { kind: 'marker-conflict' }
  /**
   * The Page holds neither its source nor the final values, or the finished operation's stored result and progress do
   * not prove which it is: left for the maintenance repair.
   */
  | { kind: 'marker-of-terminal-operation' }
  | { kind: 'recovery-required'; code: 'pointer-final-unavailable' }
  | { kind: 'zero-match' }
  | { kind: 'not-marked' };

/** A repair holds no lease, so the only clear outcomes it can see are cleared, a fence that no longer matches, and nothing matched. */
const repairResultOfClear = (cleared: ClearPageAccessTransitionResult, mode: 'never-applied' | 'applied'): RepairTerminalPageTransitionResult =>
  cleared.kind === 'cleared' ? { kind: 'cleared', mode } : cleared.kind === 'marker-conflict' ? { kind: 'marker-conflict' } : { kind: 'zero-match' };

export type TerminalOutcomeEvidence = 'never-applied' | 'applied' | 'unproven';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * What a finished operation's own stored result and progress prove about its domain. A failure counts as never
 * applied only when nothing it latched says otherwise; a success, a failure whose progress shows the domain applied,
 * and an operation closed as unproven (or whose region a repair adopted away) prove nothing about a Page still at
 * its source.
 */
export function readTerminalOutcomeEvidence(operation: Pick<AuthorizationOperationDocument, 'state' | 'result' | 'progress'>): TerminalOutcomeEvidence {
  const progress = record(operation.progress);
  const result = record(operation.result);
  if (operation.state === 'pending') return 'unproven';
  if (progress.repairRegionAdoptedAway === true) return 'unproven';
  const applied = progress.domainApplied === true || progress.headPublished === true || progress.visibilityWritten === true;
  if (operation.state === 'succeeded') return 'applied';
  const failure = record(result.failure);
  if (result.kind !== 'failed' || typeof failure.code !== 'string' || failure.code === 'repair-closed-unproven') return 'unproven';
  return applied ? 'applied' : 'never-applied';
}

/**
 * Release the marker a finished operation left behind, from the operation read on the primary and what its stored
 * result and progress prove. A Page still at its source is cleared as never applied only when the operation failed
 * and nothing of it was applied; a Page at the final values is cleared as applied only when the operation's progress
 * shows its domain applied (a pointer or hierarchy final comes from the resolver, which production does not register,
 * so those stay for the maintenance repair). Anything else is reported and left.
 */
export async function repairTerminalPageTransition(
  crowi: Crowi,
  input: {
    /** The finished operation whose leftovers are being released, as read from the primary: a marker of any other operation is not this repair's to touch. */
    operation: Pick<AuthorizationOperationDocument, '_id' | 'state' | 'result' | 'progress'>;
    intent: PageTransitionIntent;
    evidence: PageVersionEvidence;
    ports: { pointerFinalResolver: PointerFinalResolver; hierarchyFinalResolver: HierarchyFinalResolver };
  },
): Promise<RepairTerminalPageTransitionResult> {
  const marker = input.evidence.accessPolicyTransition;
  if (!markerOwnedBy(marker, input.operation._id)) return { kind: 'not-marked' };
  const pageId = input.evidence.pageId;
  if (!markerFenceMatches(marker, { kind: input.intent.kind, targetDigest: input.intent.targetDigest, pageId })) return { kind: 'marker-conflict' };
  if (input.evidence.accessGeneration !== marker.sourceDigestInputs.sourceGeneration + 1) return { kind: 'marker-of-terminal-operation' };
  const proven = readTerminalOutcomeEvidence(input.operation);
  if (proven === 'unproven') return { kind: 'marker-of-terminal-operation' };

  // At the source and proven never applied: no resolver is needed, and none is asked.
  if (proven === 'never-applied') {
    if (classifyMarkedPage(input.evidence, marker, input.intent.kind, null) !== 'source') return { kind: 'marker-of-terminal-operation' };
    const cleared = await clearPageAccessTransition(crowi, {
      pageId,
      marker,
      targetDigest: input.intent.targetDigest,
      kind: input.intent.kind,
      mode: 'never-applied',
    });
    return repairResultOfClear(cleared, 'never-applied');
  }

  const resolved = await resolveFinalForPage(crowi, input.intent, { _id: pageId, path: input.evidence.path }, input.ports);
  if (resolved.unavailable || !resolved.final) return { kind: 'recovery-required', code: 'pointer-final-unavailable' };
  if (classifyMarkedPage(input.evidence, marker, input.intent.kind, resolved.final) !== 'final') return { kind: 'marker-of-terminal-operation' };

  const cleared = await clearPageAccessTransition(crowi, {
    pageId,
    marker,
    targetDigest: input.intent.targetDigest,
    kind: input.intent.kind,
    mode: 'applied',
    final: resolved.final,
  });
  return repairResultOfClear(cleared, 'applied');
}

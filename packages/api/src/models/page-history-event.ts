import { PAGE_ACCESS_FOLLOW_CAUSES, type PageHistoryPayloadByKind } from '@crowi/api-contract';
import { Document, Model, model, Schema, Types } from 'mongoose';

import Crowi from 'src/crowi';
import { type CanonicalPageAccessBinding, isLowercaseObjectIdHex, principalKeyOf } from './page-access-canonical';
import { toStoredBinding } from './page-access-grant';
// From the leaf module, NOT `./page` — importing `GRANTS` from `page.ts`
// would form a page.ts <-> page-history-event.ts cycle (page.ts's
// `pendingHistoryEntry` mirror imports types from this file). See
// `page-grants.ts`'s doc comment for the concrete failure that cycle causes
// under `tsx` (a TDZ `ReferenceError`, reproduced via
// `rebuild-attachment-display-derivatives-sigint-harness.ts`).
import { GRANTS } from './page-grants';
import { PAGE_PERMISSION_LEVELS } from './page-permission-level';

/**
 * The bindings in effect on one side of a stored `access_policy_changed` entry, and where they came from: the Page's
 * own policy, the root policy, or an ancestor anchor named by id. Stored only: a reader sees the ancestor by a path it
 * may read, never by this id.
 */
export type PageAccessHistorySide =
  | { source: 'own'; bindings: CanonicalPageAccessBinding[] }
  | { source: 'root'; bindings: CanonicalPageAccessBinding[] }
  | { source: 'ancestor'; ancestorPageId: string; bindings: CanonicalPageAccessBinding[] };

/**
 * Each kind's payload as it is stored. `access_policy_changed` also records the bindings in effect before and after,
 * together or not at all: an entry written before they were recorded, or whose predecessor snapshot could not be
 * read, has neither. The reader turns them into the row's `accessPolicyChange`. A `follow` entry also records the
 * Page whose operation caused it, by id, when there is one; the reader turns that into the row's `accessPolicyTrigger`.
 */
export type StoredPageHistoryPayloadByKind = Omit<PageHistoryPayloadByKind, 'access_policy_changed'> & {
  access_policy_changed:
    | (Extract<PageHistoryPayloadByKind['access_policy_changed'], { action: 'install' | 'replace' | 'remove' }> & StoredAccessPolicySides)
    | (Extract<PageHistoryPayloadByKind['access_policy_changed'], { action: 'follow' }> & StoredAccessPolicySides & { causePageId?: string });
};

type StoredAccessPolicySides = { before?: PageAccessHistorySide; after?: PageAccessHistorySide };

/**
 * RFC-0021 §5.1/§5.2/§5.6 — Phase 1 (`feature-page-history-phase1-model`).
 *
 * `PageHistoryEvent` is the page-local metadata-history record: rename /
 * visibility / trash / restore / publish / creation. Hard delete is
 * deliberately NOT a kind here — it is recorded in a separate,
 * path-keyed `PageDeletionRecord` collection (RFC §5.6, Phase 4), because a
 * hard-deleted Page's own history collection is purged along with it. That
 * is also why this envelope carries no `scope` discriminator and no
 * `expiresAt` / retention index: every row here lives exactly as long as
 * the Page it belongs to.
 *
 * Phase 1 defines the schema, indexes, and payload validation ONLY. No
 * writer creates a `PageHistoryEvent` yet — that is Phase 2's command
 * cutover. The only code that touches this collection in Phase 1 is
 * `service/page-history/materialize.ts` (idempotent upsert-by-`_id` from a
 * Page outbox entry) and its tests.
 */
export const PAGE_HISTORY_EVENT_KINDS = [
  'page_created',
  'page_renamed',
  'visibility_changed',
  'page_trashed',
  'page_restored',
  'draft_published',
  'access_policy_changed',
] as const;
export type PageHistoryEventKind = (typeof PAGE_HISTORY_EVENT_KINDS)[number];

export const PAGE_HISTORY_EVENT_SOURCES = ['web', 'oauth', 'pat', 'collab', 'system'] as const;
export type PageHistoryEventSource = (typeof PAGE_HISTORY_EVENT_SOURCES)[number];

/**
 * The field set each kind's payload owns — the authoritative table the
 * `pre('validate')` hook below enforces against. NOT exported: earlier
 * revisions of this feature also fed this table into
 * `service/page-history/materialize.ts`'s drain identity filter (a
 * content-based "does this payload still look the same" check); the spec
 * later replaced that with matching `Page.pendingHistoryEntry.entryId`
 * alone (see `models/page.ts`'s `PendingHistoryEntry` doc comment), so this
 * table's only remaining job is this schema's own kind-scoped validation.
 */
const PAYLOAD_FIELDS_BY_KIND: Record<PageHistoryEventKind, readonly string[]> = {
  page_created: ['path', 'grant', 'status'],
  page_renamed: ['fromPath', 'toPath', 'redirectCreated', 'subtree'],
  visibility_changed: ['fromGrant', 'toGrant'],
  page_trashed: ['fromPath', 'toPath'],
  page_restored: ['fromPath', 'toPath'],
  draft_published: ['fromStatus', 'toStatus'],
  access_policy_changed: ['action', 'operationId'],
};

/**
 * Fields a kind may carry but need not: `access_policy_changed` records its before/after bindings, and entries
 * written before those were recorded (or whose predecessor snapshot could not be read) have neither. `cause` and
 * `causePageId` belong to a `follow` entry alone, which the kind's own check below enforces.
 */
const OPTIONAL_PAYLOAD_FIELDS_BY_KIND: Partial<Record<PageHistoryEventKind, readonly string[]>> = {
  access_policy_changed: ['before', 'after', 'cause', 'causePageId'],
};

const allowedFieldsOf = (kind: PageHistoryEventKind): readonly string[] => [...PAYLOAD_FIELDS_BY_KIND[kind], ...(OPTIONAL_PAYLOAD_FIELDS_BY_KIND[kind] ?? [])];

/** Every field name that appears in ANY kind's payload — the superset the nested `payload` schema declares. */
const ALL_PAYLOAD_FIELDS = Array.from(new Set([...Object.values(PAYLOAD_FIELDS_BY_KIND).flat(), ...Object.values(OPTIONAL_PAYLOAD_FIELDS_BY_KIND).flat()]));

const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value === 'object' && !Array.isArray(value);

/** A policy holds at most 256 bindings (`MAX_BINDINGS_PER_POLICY`). */
const MAX_HISTORY_BINDINGS = 256;
const BINDING_KEYS = ['principalType', 'principalId', 'level'];

/**
 * A binding as a policy stores it, and nothing else. Stricter than a grant row: every producer refuses the link holder
 * at `manage`, so an entry recording one is not a change any producer made.
 */
const isHistoryBinding = (value: unknown): boolean => {
  if (!isRecord(value) || !Object.keys(value).every((key) => BINDING_KEYS.includes(key))) return false;
  const binding = toStoredBinding(value);
  return binding !== null && !(binding.principalType === 'linkClaimant' && binding.level === 'manage');
};

function isHistorySide(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((key) => key !== 'source' && key !== 'ancestorPageId' && key !== 'bindings')) return false;
  if (value.source === 'ancestor') {
    if (!isLowercaseObjectIdHex(value.ancestorPageId)) return false;
  } else if (value.source !== 'own' && value.source !== 'root') {
    return false;
  } else if (value.ancestorPageId !== undefined && value.ancestorPageId !== null) {
    return false;
  }
  if (!Array.isArray(value.bindings) || value.bindings.length > MAX_HISTORY_BINDINGS || !value.bindings.every(isHistoryBinding)) return false;
  const keys = value.bindings.map(principalKeyOf);
  return new Set(keys).size === keys.length;
}

/** Shared, side-effect-free payload validation for durable writes and pending read projection. */
const invalidPayloadField = (kind: PageHistoryEventKind, payload: unknown): string | null => {
  if (!isRecord(payload)) return 'payload';
  const allowed = allowedFieldsOf(kind);
  const forbidden = Object.keys(payload).find((field) => !allowed.includes(field));
  if (forbidden != null) return forbidden;
  const missing = PAYLOAD_FIELDS_BY_KIND[kind].find((field) => payload[field] === undefined || payload[field] === null);
  if (missing != null) return missing;

  switch (kind) {
    case 'page_created':
      if (typeof payload.path !== 'string') return 'path';
      if (!GRANTS.includes(payload.grant as (typeof GRANTS)[number])) return 'grant';
      return payload.status === 'published' || payload.status === 'draft' ? null : 'status';
    case 'page_renamed':
      if (typeof payload.fromPath !== 'string') return 'fromPath';
      if (typeof payload.toPath !== 'string') return 'toPath';
      if (typeof payload.redirectCreated !== 'boolean') return 'redirectCreated';
      return typeof payload.subtree === 'boolean' ? null : 'subtree';
    case 'visibility_changed':
      if (!GRANTS.includes(payload.fromGrant as (typeof GRANTS)[number])) return 'fromGrant';
      return GRANTS.includes(payload.toGrant as (typeof GRANTS)[number]) ? null : 'toGrant';
    case 'page_trashed':
    case 'page_restored':
      if (typeof payload.fromPath !== 'string') return 'fromPath';
      return typeof payload.toPath === 'string' ? null : 'toPath';
    case 'draft_published':
      if (payload.fromStatus !== 'draft') return 'fromStatus';
      return payload.toStatus === 'published' ? null : 'toStatus';
    case 'access_policy_changed':
      if (payload.action !== 'install' && payload.action !== 'replace' && payload.action !== 'remove' && payload.action !== 'follow') return 'action';
      if (!isLowercaseObjectIdHex(payload.operationId)) return 'operationId';
      {
        const hasCause = payload.cause !== undefined && payload.cause !== null;
        const hasCausePage = payload.causePageId !== undefined && payload.causePageId !== null;
        if (payload.action === 'follow') {
          if (!(PAGE_ACCESS_FOLLOW_CAUSES as readonly unknown[]).includes(payload.cause)) return 'cause';
          // A repair names no Page: it was not caused by an operation on one.
          if (payload.cause === 'recovery' ? hasCausePage : hasCausePage && !isLowercaseObjectIdHex(payload.causePageId)) return 'causePageId';
        } else {
          if (hasCause) return 'cause';
          if (hasCausePage) return 'causePageId';
        }
      }
      {
        const hasBefore = payload.before !== undefined && payload.before !== null;
        const hasAfter = payload.after !== undefined && payload.after !== null;
        // One side alone would read as a change from (or to) nothing.
        if (hasBefore !== hasAfter) return hasBefore ? 'after' : 'before';
        if (hasBefore && !isHistorySide(payload.before)) return 'before';
        if (hasAfter && !isHistorySide(payload.after)) return 'after';
      }
      return null;
  }
};

export function isValidPageHistoryEventPayload(kind: PageHistoryEventKind, payload: unknown): payload is StoredPageHistoryPayloadByKind[PageHistoryEventKind] {
  return invalidPayloadField(kind, payload) === null;
}

export interface PageHistoryEventDocument extends Document {
  _id: Types.ObjectId;
  page: Types.ObjectId;
  sequence: number;
  kind: PageHistoryEventKind;
  actor: Types.ObjectId | null;
  occurredAt: Date;
  operationId: string;
  source: PageHistoryEventSource;
  payload: StoredPageHistoryPayloadByKind[PageHistoryEventKind];
}

// biome-ignore lint/suspicious/noEmptyInterface: Phase 1 adds no statics — materialize.ts talks to the base Model directly.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PageHistoryEventModel extends Model<PageHistoryEventDocument> {}

const historyBindingSchema = new Schema(
  {
    principalType: { type: String, enum: ['role', 'user', 'linkClaimant'] },
    principalId: { type: String },
    level: { type: String, enum: PAGE_PERMISSION_LEVELS },
  },
  { _id: false, strict: 'throw' },
);

const historySideSchema = new Schema(
  {
    source: { type: String, enum: ['own', 'root', 'ancestor'] },
    ancestorPageId: { type: String },
    bindings: { type: [historyBindingSchema], default: undefined },
  },
  { _id: false, strict: 'throw' },
);

/**
 * The nested `payload` schema. A superset of every kind's fields, all
 * individually optional at the raw-schema level (so a single Mongoose
 * SchemaType can represent all 6 shapes without `Mixed`); the
 * `pre('validate')` hook below is what actually enforces "kind X requires
 * exactly kind X's fields and none of anyone else's" (RFC §5.1: "not
 * `Mixed`" + the spec's Validation contract: "`payload` は kind 別 schema で
 * 検証する"). Declaring only these named fields also means an unlisted key
 * (`grantedUsers`, a user id, a share token, an email — AC-2) is silently
 * stripped by Mongoose's default `strict: true` cast before the hook even
 * runs.
 *
 * Exported so `models/page.ts`'s `pendingHistoryEntry.event` mirror (the
 * pre-materialization outbox copy of this same envelope) can reuse the
 * identical schema instead of a second Mixed/duplicated definition.
 *
 * `strict: 'throw'` (codex review attempt 2, AC-2's test-plan wording:
 * "禁止フィールドを含む payload が schema で拒否される" — REJECTED, not silently
 * stripped). Mongoose's default `strict: true` casts an undeclared key
 * (`grantedUsers`, a user id, a share token, an email — none of which are
 * declared fields on ANY kind here) out of the document silently, before
 * `pre('validate')` below ever runs — which satisfies "the schema doesn't
 * store it" but not "rejected". `'throw'` makes assigning an undeclared key
 * a synchronous `StrictModeError` instead, at both `new PageHistoryEvent(...)`
 * and the `pendingHistoryEntry.event` outbox mirror in `models/page.ts`
 * (same schema object — desirable defense in depth, not a separate change).
 */
export const pageHistoryEventPayloadSchema = new Schema(
  {
    path: { type: String },
    grant: { type: Number, enum: GRANTS },
    status: { type: String, enum: ['published', 'draft'] },
    fromPath: { type: String },
    toPath: { type: String },
    redirectCreated: { type: Boolean },
    subtree: { type: Boolean },
    fromGrant: { type: Number, enum: GRANTS },
    toGrant: { type: Number, enum: GRANTS },
    fromStatus: { type: String, enum: ['draft'] },
    toStatus: { type: String, enum: ['published'] },
    action: { type: String, enum: ['install', 'replace', 'remove', 'follow'] },
    operationId: { type: String },
    cause: { type: String, enum: PAGE_ACCESS_FOLLOW_CAUSES },
    causePageId: { type: String },
    before: { type: historySideSchema, default: undefined },
    after: { type: historySideSchema, default: undefined },
  },
  { _id: false, strict: 'throw' },
);

const pageHistoryEventSchema = new Schema<PageHistoryEventDocument, PageHistoryEventModel>({
  page: { type: Schema.Types.ObjectId, ref: 'Page', required: true },
  sequence: { type: Number, required: true },
  kind: { type: String, enum: PAGE_HISTORY_EVENT_KINDS, required: true },
  actor: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  occurredAt: { type: Date, required: true },
  operationId: { type: String, required: true },
  source: { type: String, enum: PAGE_HISTORY_EVENT_SOURCES, required: true },
  payload: { type: pageHistoryEventPayloadSchema, required: true },
});

// RFC §5.3 — `{ page, sequence }` is the page-local ordering key and the
// cross-collection half of the normative "no shared sequence" invariant
// (see `service/page-history/repair.ts`).
pageHistoryEventSchema.index({ page: 1, sequence: 1 }, { unique: true, name: 'pageHistoryEvent_page_sequence_unique' });
pageHistoryEventSchema.index({ page: 1, sequence: -1, _id: -1 }, { name: 'pageHistoryEvent_page_sequence_cursor' });
// RFC §5.3 — makes a command retry idempotent while still allowing a single
// higher-level operation to write several different kinds (e.g. a
// body-plus-grant save's content + visibility rows share one operationId).
pageHistoryEventSchema.index({ page: 1, operationId: 1, kind: 1 }, { unique: true, name: 'pageHistoryEvent_page_operationId_kind_unique' });

/**
 * Kind-scoped payload validation (RFC §5.1: "not `Mixed`"; spec Validation
 * contract: "`payload` は kind 別 schema で検証する"). A single merged schema
 * would let a `visibility_changed` event carry `page_created`'s `path`
 * field, since both are declared on the same superset schema above — this
 * hook is what actually makes each kind's payload shape effective.
 */
pageHistoryEventSchema.pre('validate', function () {
  const required = PAYLOAD_FIELDS_BY_KIND[this.kind as PageHistoryEventKind];
  if (required == null) {
    // `kind`'s own `enum` validator already rejects an unknown kind — this
    // is defense in depth only, never the primary guard.
    return;
  }

  const payloadObj =
    (this.payload as unknown as { toObject?: () => Record<string, unknown> })?.toObject?.() ?? (this.payload as unknown as Record<string, unknown>) ?? {};

  const invalidField = invalidPayloadField(this.kind, payloadObj);
  if (invalidField != null) {
    this.invalidate(`payload.${invalidField}`, `payload.${invalidField} is not valid for kind "${this.kind}"`);
  }

  const allowed = allowedFieldsOf(this.kind);
  for (const field of ALL_PAYLOAD_FIELDS) {
    const hasValue = payloadObj[field] !== undefined && payloadObj[field] !== null;
    if (!allowed.includes(field) && hasValue) {
      this.invalidate(`payload.${field}`, `payload.${field} is not a valid field for kind "${this.kind}"`);
    }
  }
  for (const field of required) {
    if (payloadObj[field] === undefined || payloadObj[field] === null) {
      this.invalidate(`payload.${field}`, `payload.${field} is required for kind "${this.kind}"`);
    }
  }
});

export default (_crowi: Crowi) => {
  const PageHistoryEvent = model<PageHistoryEventDocument, PageHistoryEventModel>('PageHistoryEvent', pageHistoryEventSchema);
  return PageHistoryEvent;
};

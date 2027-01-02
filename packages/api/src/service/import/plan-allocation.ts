/**
 * The ids, keys and dates an import plan settles before anything is written. Nothing here reserves a value: the ids are
 * random, and their absence in the target is only checked.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type BundleRef, type BundleSource, type DateString, type Digest, qualifyRef, sha256Hex, sourceRefDigest } from '@crowi/import-contract';
import { Types } from 'mongoose';
import { creationInternalPath } from 'src/models/access-components';
import type { AllocatedIdentity, ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { displayDerivativeKeyCandidates } from 'src/util/image-display-derivative';
import { IMPORT_ACTOR_KEY_PREFIX, IMPORT_MEMBERSHIP_ADD_COMMAND, IMPORT_ROLE_CREATE_COMMAND } from './authority';
import type {
  Contribution,
  ImportPlan,
  ImportPlanStep,
  MembershipPlanEntry,
  PersonPlanEntry,
  PlanCode,
  PlanIssue,
  PlanLoss,
  PlanRef,
  PolicyAllocation,
  RevisionPlan,
  RolePlanEntry,
  SelectedRevisionPlan,
  StepKind,
  TargetId,
} from './plan-types';

export const IMPORT_POLICY_CREATE_COMMAND = 'import.policies.create';

export type ImportIdSource = Readonly<{ now: () => DateString; objectId: () => TargetId; uuid: () => string }>;

export function createImportIdSource(overrides: { clock?: () => Date; random?: (size: number) => Buffer; uuid?: () => string } = {}): ImportIdSource {
  const clock = overrides.clock ?? (() => new Date());
  const random = overrides.random ?? randomBytes;
  return { now: () => clock().toISOString(), objectId: () => random(12).toString('hex'), uuid: overrides.uuid ?? randomUUID };
}

/** UTF-8 byte order, which is code point order: surrogate pairs sort above the rest of the BMP. */
export function compareUtf8(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const rank = (unit: number) => (unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit);
    return rank(x) - rank(y);
  }
  return a.length - b.length;
}

export const sortByRef = <T extends { ref: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => compareUtf8(a.ref, b.ref));

/** Groups keep the order in which their keys and members are met. */
export function groupBy<K, T>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

export const importTextDigest = (value: string): Digest => sha256Hex(Buffer.from(value, 'utf8'));

export const importRecordDigest = (source: BundleSource, ref: BundleRef): Digest => sourceRefDigest(qualifyRef(source, ref));

export function importIssue(code: PlanCode, issue: Partial<Omit<PlanIssue, 'code'>> = {}): PlanIssue {
  return { code, refs: [], targetIds: [], subjects: [], ...issue };
}

export const importIdempotencyKey = (
  runId: TargetId,
  kind: 'role' | 'membership' | 'creation' | 'revision' | 'policy' | 'attachment-record',
  target: string,
): string => `import-v1:${runId}:${kind}:${target}`;

// ---------------------------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------------------------

export function deriveImportAttachmentKeys(input: { pageId: TargetId; attachmentId: TargetId; filename: string; sourceRefDigest: Digest }) {
  const basename = (input.filename.split(/[/\\]/).pop() ?? '').normalize('NFC').trim();
  const unsafe = basename === '' || basename === '.' || basename === '..' || /[\p{Cc}\p{Cf}]/u.test(basename) || Buffer.byteLength(basename, 'utf8') > 255;
  const name = unsafe ? `attachment-${input.sourceRefDigest.slice(0, 16)}` : basename;
  return {
    originalNameDigest: importTextDigest(input.filename),
    fileName: name,
    originalName: name,
    blobKey: `attachment/${input.pageId}/${input.attachmentId}`,
    derivativeKeys: displayDerivativeKeyCandidates(input.pageId, input.attachmentId),
  };
}

// ---------------------------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------------------------

export type ImportPageIds = Readonly<{
  pageId: TargetId;
  creationId: TargetId;
  creationKey: string;
  internalPath: string;
  policy: PolicyAllocation;
}>;
export type ImportRevisionIds = Readonly<Pick<SelectedRevisionPlan, 'revisionId' | 'stageId' | 'revisionKey' | 'historyOperationId' | 'historyEntryId'>>;
export type ImportAttachmentIds = Readonly<ReturnType<typeof deriveImportAttachmentKeys> & { attachmentId: TargetId; recordKey: string }>;

export type ImportIdentifiers = Readonly<{
  pages: ReadonlyMap<PlanRef, ImportPageIds>;
  revisions: ReadonlyMap<PlanRef, ImportRevisionIds>;
  attachments: ReadonlyMap<PlanRef, ImportAttachmentIds>;
}>;

export function allocateImportIdentifiers(
  input: {
    runId: TargetId;
    source: BundleSource;
    pages: readonly PlanRef[];
    revisions: readonly PlanRef[];
    attachments: readonly Readonly<{ ref: BundleRef<'attachment'>; pageRef: PlanRef; filename: string }>[];
  },
  ids: ImportIdSource,
): ImportIdentifiers {
  const { runId } = input;
  const pages = new Map<PlanRef, ImportPageIds>();
  for (const ref of [...input.pages].sort(compareUtf8)) {
    const pageId = ids.objectId();
    const creationId = ids.objectId();
    const policyId = ids.objectId();
    pages.set(ref, {
      pageId,
      creationId,
      creationKey: importIdempotencyKey(runId, 'creation', pageId),
      internalPath: creationInternalPath(new Types.ObjectId(pageId)),
      policy: {
        pageRef: ref,
        policyId,
        headRevision: ids.objectId(),
        manifestId: ids.objectId(),
        operationId: ids.objectId(),
        idempotencyKey: importIdempotencyKey(runId, 'policy', policyId),
      },
    });
  }
  const revisions = new Map<PlanRef, ImportRevisionIds>();
  for (const ref of [...input.revisions].sort(compareUtf8)) {
    const revisionId = ids.objectId();
    revisions.set(ref, {
      revisionId,
      stageId: ids.objectId(),
      revisionKey: importIdempotencyKey(runId, 'revision', revisionId),
      historyOperationId: ids.uuid(),
      historyEntryId: ids.objectId(),
    });
  }
  const attachments = new Map<PlanRef, ImportAttachmentIds>();
  for (const { ref, pageRef, filename } of sortByRef(input.attachments)) {
    const page = pages.get(pageRef);
    if (!page) throw new Error('import attachment of an unallocated page');
    const attachmentId = ids.objectId();
    attachments.set(ref, {
      attachmentId,
      recordKey: importIdempotencyKey(runId, 'attachment-record', attachmentId),
      ...deriveImportAttachmentKeys({ pageId: page.pageId, attachmentId, filename, sourceRefDigest: importRecordDigest(input.source, ref) }),
    });
  }
  return { pages, revisions, attachments };
}

export function collectAllocatedIdentities(input: {
  runId: TargetId;
  people: readonly PersonPlanEntry[];
  roles: readonly RolePlanEntry[];
  memberships: readonly MembershipPlanEntry[];
  pages: readonly Readonly<{ pageId: TargetId; creationId: TargetId }>[];
  revisions: readonly RevisionPlan[];
  policySlots: readonly PolicyAllocation[];
  attachments: readonly Readonly<{ attachmentId: TargetId }>[];
}): AllocatedIdentity[] {
  const actorKey = `${IMPORT_ACTOR_KEY_PREFIX}${input.runId}`;
  const operation = (id: TargetId, command: string, idempotencyKey: string): AllocatedIdentity => ({
    kind: 'operation',
    id,
    actorKey,
    command,
    idempotencyKey,
  });
  const out: AllocatedIdentity[] = [];
  for (const { step } of input.people) {
    if (step.kind !== 'person.create') continue;
    out.push({ kind: 'user', id: step.userId }, { kind: 'audit-operation', id: step.auditOperationId });
  }
  for (const { step } of input.roles) {
    if (step.kind !== 'role.create') continue;
    out.push({ kind: 'role', id: step.roleId }, operation(step.operationId, IMPORT_ROLE_CREATE_COMMAND, step.idempotencyKey));
  }
  for (const { step } of input.memberships) out.push(operation(step.operationId, IMPORT_MEMBERSHIP_ADD_COMMAND, step.idempotencyKey));
  for (const page of input.pages) out.push({ kind: 'page', id: page.pageId }, { kind: 'creation', id: page.creationId });
  for (const revision of input.revisions) {
    if (!revision.selected) continue;
    out.push(
      { kind: 'revision', id: revision.revisionId },
      { kind: 'stage', id: revision.stageId },
      { kind: 'history-operation', id: revision.historyOperationId },
      { kind: 'history-entry', id: revision.historyEntryId },
    );
  }
  for (const slot of input.policySlots) {
    out.push(
      { kind: 'policy', id: slot.policyId },
      { kind: 'manifest', id: slot.manifestId, policyId: slot.policyId, policyRevision: slot.headRevision },
      operation(slot.operationId, IMPORT_POLICY_CREATE_COMMAND, slot.idempotencyKey),
    );
  }
  for (const attachment of input.attachments) out.push({ kind: 'attachment', id: attachment.attachmentId });
  return out;
}

/** `stateRevisions` are the allocated Role state revisions, which are not identities of their own. */
export async function assertAllocatedIdsAbsent(
  ids: readonly AllocatedIdentity[],
  reader: Pick<ImportPlanTargetReader, 'checkAllocatedIds'>,
  stateRevisions: readonly string[],
): Promise<PlanIssue | null> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const see = (value: string) => (seen.has(value) ? duplicates.add(value) : seen.add(value));
  for (const identity of ids) {
    see(identity.id);
    if (identity.kind === 'manifest') see(identity.policyRevision);
  }
  stateRevisions.forEach(see);
  const taken = duplicates.size > 0 ? [...duplicates] : (await reader.checkAllocatedIds(ids)).map((identity) => identity.id);
  return taken.length === 0 ? null : importIssue('identity-taken', { targetIds: [...new Set(taken)].sort(compareUtf8) });
}

// ---------------------------------------------------------------------------------------------
// Revision dates and selection
// ---------------------------------------------------------------------------------------------

export function classifyImportBody(body: string): Pick<SelectedRevisionPlan, 'sourceBodyDigest' | 'sourceBodyBytes'> & {
  bodyConversion: 'none' | 'empty' | 'whitespace';
} {
  return {
    sourceBodyDigest: importTextDigest(body),
    sourceBodyBytes: Buffer.byteLength(body, 'utf8'),
    bodyConversion: body.length === 0 ? 'empty' : body.trim().length === 0 ? 'whitespace' : 'none',
  };
}

export type ImportRevisionInput = Readonly<{
  ref: PlanRef;
  page: PlanRef;
  ordinal: number;
  date: DateString | null;
  dateKnown: boolean;
  current: boolean;
  sourceBodyDigest: Digest;
  sourceBodyBytes: number;
  bodyConversion: SelectedRevisionPlan['bodyConversion'];
}>;
export type ImportDatedRevision = Readonly<Omit<ImportRevisionInput, 'date'> & { createdAt: DateString }>;
export type ImportDatedPage = Readonly<{ ref: PlanRef; createdAt: DateString | null; revisions: readonly ImportDatedRevision[] }>;

export function planRevisionDates(input: {
  pages: readonly Readonly<{ ref: PlanRef; createdAt?: DateString | null }>[];
  revisions: readonly ImportRevisionInput[];
  executionAt: DateString;
}): Contribution<Readonly<{ pages: readonly ImportDatedPage[]; losses: readonly PlanLoss[] }>> {
  const now = Date.parse(input.executionAt);
  const past = (date: DateString | null | undefined): DateString | null => (date && Date.parse(date) <= now ? date : null);
  const byPage = groupBy(input.revisions, (revision) => revision.page);
  const issues: PlanIssue[] = [];
  const pages: ImportDatedPage[] = [];
  const losses: PlanLoss[] = [];
  for (const page of sortByRef(input.pages)) {
    const subjects: PlanIssue['subjects'] = [{ kind: 'page', ref: page.ref, path: null, title: null, name: null }];
    const group = (byPage.get(page.ref) ?? []).sort((a, b) => a.ordinal - b.ordinal || compareUtf8(a.ref, b.ref));
    if (group.length > 0 && group.some((revision, i) => revision.current !== (i === group.length - 1))) {
      issues.push(importIssue('current-not-last', { refs: [page.ref], subjects }));
      continue;
    }
    const known = group.map((revision) => (revision.bodyConversion === 'helper' ? input.executionAt : revision.dateKnown ? past(revision.date) : null));
    const future = group.filter((revision) => revision.bodyConversion !== 'helper' && revision.date && Date.parse(revision.date) > now).length;
    if (future > 0) {
      losses.push({
        kind: 'futureDate',
        ref: page.ref,
        diagnosticId: null,
        subjects,
        action: 'unknown-date',
        count: future,
      });
    }
    let previous = known.find((date) => date !== null) ?? input.executionAt;
    const revisions = group.map(({ date: _date, ...revision }, i): ImportDatedRevision => {
      previous = known[i] ?? previous;
      return { ...revision, createdAt: previous, dateKnown: known[i] !== null };
    });
    pages.push({ ref: page.ref, createdAt: past(page.createdAt), revisions });
  }
  return issues.length > 0 ? { kind: 'issues', issues, complete: true } : { kind: 'complete', value: { pages, losses } };
}

export type ImportSelectedPage = Readonly<{
  ref: PlanRef;
  createdAt: DateString;
  updatedAt: DateString;
  lastUpdateUserId: TargetId;
  currentRevisionId: TargetId;
}>;

export function applyImportRevisionSelection(input: {
  pages: readonly ImportDatedPage[];
  /** A page that is not named keeps every revision. */
  choices: ReadonlyMap<PlanRef, 'all' | 'current-only'>;
  identifiers: ReadonlyMap<PlanRef, ImportRevisionIds>;
  authors: ReadonlyMap<PlanRef, TargetId>;
}): Readonly<{ pages: readonly ImportSelectedPage[]; revisions: readonly RevisionPlan[] }> {
  const pages: ImportSelectedPage[] = [];
  const revisions: RevisionPlan[] = [];
  for (const page of input.pages) {
    const currentOnly = input.choices.get(page.ref) === 'current-only';
    let parentRevisionId: TargetId | null = null;
    let sequence = 0;
    let first: ImportDatedRevision | undefined;
    for (const revision of page.revisions) {
      const sourceOrdinal = revision.bodyConversion === 'helper' ? null : revision.ordinal;
      if (currentOnly && !revision.current) {
        revisions.push({ ref: revision.ref as BundleRef<'revision'>, pageRef: page.ref, sourceOrdinal: revision.ordinal, selected: false });
        continue;
      }
      const identifiers = input.identifiers.get(revision.ref);
      const authorId = input.authors.get(revision.ref);
      if (!identifiers || !authorId) throw new Error('import revision without identifiers or author');
      first ??= revision;
      sequence++;
      revisions.push({
        ref: revision.ref,
        pageRef: page.ref,
        ...identifiers,
        sourceOrdinal,
        sequence,
        parentRevisionId,
        authorId,
        createdAt: revision.createdAt,
        dateKnown: revision.dateKnown,
        sourceBodyDigest: revision.sourceBodyDigest,
        sourceBodyBytes: revision.sourceBodyBytes,
        bodyConversion: revision.bodyConversion,
        selected: true,
      });
      parentRevisionId = identifiers.revisionId;
      if (revision.current) {
        pages.push({
          ref: page.ref,
          createdAt: page.createdAt ?? first.createdAt,
          updatedAt: revision.createdAt,
          lastUpdateUserId: authorId,
          currentRevisionId: identifiers.revisionId,
        });
      }
    }
  }
  return { pages: sortByRef(pages), revisions: sortByRef(revisions) };
}

export const sortById = <T extends Readonly<{ id: string }>>(items: readonly T[]): T[] => [...items].sort((a, b) => compareUtf8(a.id, b.id));

/** Whether both hold the same values, whatever their order and repetition. */
export function sameStrings(a: Iterable<string>, b: Iterable<string>): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

/** A page path without the trailing slash of a portal: what an anchor of the hierarchy is addressed by. */
const basePath = (path: string): string => path.replace(/\/$/, '');

/** The order the page blocks run in: shallow bases first, then byte order, a portal before the ordinary page of its base. */
export function orderImportPages<T extends Readonly<{ path: string }>>(pages: readonly T[]): T[] {
  const depth = (path: string) => basePath(path).split('/').length;
  return [...pages].sort(
    (a, b) => depth(a.path) - depth(b.path) || compareUtf8(basePath(a.path), basePath(b.path)) || Number(!a.path.endsWith('/')) - Number(!b.path.endsWith('/')),
  );
}

export const personUserId = ({ step }: PersonPlanEntry): TargetId => (step.kind === 'person.create' ? step.userId : step.expected.userId);
export const roleIdOf = ({ step }: RolePlanEntry): TargetId => (step.kind === 'role.create' ? step.roleId : step.expected.roleId);

/** The smallest reference planned for each target id, which is what orders the memberships. */
function representatives<T extends Readonly<{ ref: PlanRef }>>(entries: readonly T[], idOf: (entry: T) => TargetId): Map<TargetId, PlanRef> {
  const out = new Map<TargetId, PlanRef>();
  for (const entry of sortByRef(entries)) if (!out.has(idOf(entry))) out.set(idOf(entry), entry.ref);
  return out;
}

/** The fixed order of a complete plan: people, roles, memberships, one block per page, the final verification. */
export function buildImportSteps(plan: Omit<ImportPlan, 'steps'>): ImportPlanStep[] {
  const steps: ImportPlanStep[] = [];
  const add = (kind: StepKind, ref: PlanRef, targetId: TargetId) => steps.push({ index: steps.length, kind, ref, targetId });

  for (const entry of sortByRef(plan.people)) add(entry.step.kind, entry.ref, personUserId(entry));
  for (const entry of sortByRef(plan.roles)) add(entry.step.kind, entry.ref, roleIdOf(entry));

  const userRefs = representatives(plan.people, personUserId);
  const roleRefs = representatives(plan.roles, roleIdOf);
  const order = (entry: MembershipPlanEntry) => [userRefs.get(entry.step.userId) ?? '', roleRefs.get(entry.step.roleId) ?? ''];
  for (const entry of [...plan.memberships].sort((a, b) => compareUtf8(order(a)[0], order(b)[0]) || compareUtf8(order(a)[1], order(b)[1]))) {
    add('membership.add', entry.ref, entry.step.userId);
  }

  const attachments = groupBy(sortByRef(plan.attachments), (attachment) => attachment.pageRef);
  const revisions = groupBy(
    plan.revisions.filter((revision): revision is SelectedRevisionPlan => revision.selected),
    (revision) => revision.pageRef,
  );
  for (const page of orderImportPages(plan.pages)) {
    for (const attachment of attachments.get(page.ref) ?? []) add('attachment.store', attachment.ref, attachment.attachmentId);
    add('page.create', page.ref, page.pageId);
    const selected = [...(revisions.get(page.ref) ?? [])].sort((a, b) => a.sequence - b.sequence);
    // The oldest selected revision is published by `page.create`.
    for (const revision of selected.slice(1)) add('revision.append', revision.ref, revision.revisionId);
    add('page.verify', page.ref, page.pageId);
  }
  add('run.verify', 'helper/run', plan.runId);
  return steps;
}

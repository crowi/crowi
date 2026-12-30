import { Schema, type Types } from 'mongoose';

/**
 * Whether a raw Mongo field was present on the stored row, kept separate from
 * its value: an absent field, an explicit `null` and a value are three
 * different on-disk states even though the read decision folds the first two
 * together. Only the protected-write boundary needs the distinction.
 */
export type RawFieldEvidence<T> = { present: false } | { present: true; value: T };

/** Absent and present-null both read as null; a value is returned as it is. */
export const nullOrValue = <T>(evidence: RawFieldEvidence<T | null>): T | null => (evidence.present && evidence.value !== null ? evidence.value : null);

/** The deterministic hash that fences a Page-only transition to the state it was started from. */
export type AccessFence = string;

/**
 * The pre-marker state of a Page, recorded on the marker so the transition's
 * fence stays reproducible after the Page moves on. ObjectIds are canonicalized
 * to lowercase hex when the fence is hashed; the marker stores them natively.
 */
export interface PageTransitionSourceDigestInputs {
  sourceGeneration: number;
  effectiveAccessPolicyId: RawFieldEvidence<Types.ObjectId | null>;
  path: string;
  status: RawFieldEvidence<string | null>;
  creator: RawFieldEvidence<Types.ObjectId | null>;
  grant: RawFieldEvidence<number | null>;
  grantedUsers: RawFieldEvidence<readonly Types.ObjectId[]>;
}

/**
 * The Page-only marker of an in-flight authorization transition. Only a Page
 * carries one — policies and actor snapshots have no transition state; their
 * versions advance by an atomic update of their own document.
 */
export interface PageAccessTransition {
  operationId: Types.ObjectId;
  kind: string;
  fence: AccessFence;
  sourceDigestInputs: PageTransitionSourceDigestInputs;
}

const rawEvidenceSchema = (valueType: unknown) =>
  new Schema(
    {
      present: { type: Boolean, required: true },
      // No default anywhere: an absent value stays absent so `{ present: false }` round-trips.
      value: { type: valueType as never, default: undefined },
    },
    { _id: false },
  );

const sourceDigestInputsSchema = new Schema(
  {
    sourceGeneration: { type: Number, required: true },
    effectiveAccessPolicyId: { type: rawEvidenceSchema(Schema.Types.ObjectId), required: true },
    path: { type: String, required: true },
    status: { type: rawEvidenceSchema(String), required: true },
    creator: { type: rawEvidenceSchema(Schema.Types.ObjectId), required: true },
    grant: { type: rawEvidenceSchema(Number), required: true },
    grantedUsers: { type: rawEvidenceSchema([Schema.Types.ObjectId]), required: true },
  },
  { _id: false },
);

/**
 * Runtime sub-schema of `Page.accessPolicyTransition`. Mongoose needs a Schema
 * value at the field declaration, so this is exported for `page.ts` (and its
 * test) alone; nothing else may build a second write surface on it.
 */
export const pageAccessTransitionSchema = new Schema(
  {
    operationId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, required: true },
    fence: { type: String, required: true },
    sourceDigestInputs: { type: sourceDigestInputsSchema, required: true },
  },
  { _id: false },
);

/**
 * The marker kind a Page carries between the insert of a creation and its publication. A Page holding it lives at
 * an internal path and is never a member of a topology, so nothing generic (the transition sweep, the terminal
 * repair) may act on it: only the creation's own publish, fence and cancel do.
 */
export const CREATION_MARKER_KIND = 'creation';

/** Where creation Pages wait for their publication. Not creatable through any public name check (it starts with `/_`). */
export const CREATION_INTERNAL_PATH_PREFIX = '/_crowi-internal/creation/';

export const creationInternalPath = (pageId: Types.ObjectId): string => `${CREATION_INTERNAL_PATH_PREFIX}${pageId.toHexString().toLowerCase()}`;

export type CreationCommand = 'pages.create' | 'drafts.create' | 'user-home' | 'import.page.create';
export type CreationReceiptState = 'prepared' | 'published' | 'cancelled';

/** The scope a creation was accepted under; the publication refuses when the scope it resolves now differs. */
export interface CreationReceiptScope {
  authority: 'legacy' | 'model';
  anchorPageId: Types.ObjectId | null;
  policyId: Types.ObjectId | null;
  headRevision: string | null;
  authorizationEpoch: number | null;
  manifestDigest: string | null;
}

/** The import step a creation of a data import belongs to. */
export interface CreationImportOwner {
  runId: string;
  stepIndex: number;
  planDigest: string;
  creationKey: string;
  /** Covers every value the step fixed, the final policy and the dates included. */
  valuesDigest: string;
}

/**
 * The private receipt of a creation. It names who asked (`actorKey`), for what (`command`, `requestedPath`, the
 * request `fingerprint`), the fixed seed identities and the initial visibility, and the scope it was accepted
 * under. It never carries the body. Only the hierarchy creation writers set or advance it, and no Page serializer
 * returns it.
 */
export interface CreationReceipt {
  creationId: Types.ObjectId;
  actorKey: string;
  command: CreationCommand;
  requestedPath: string;
  fingerprint: string;
  seedRevisionId: Types.ObjectId;
  seedStageId: Types.ObjectId;
  initialGrant: number;
  initialGrantedUsers: Types.ObjectId[];
  contentType: 'markdown' | 'artifact';
  scope: CreationReceiptScope;
  state: CreationReceiptState;
  lastFencedBy: Types.ObjectId | null;
  /** Present exactly on the creation of a data import. */
  importOwner?: CreationImportOwner;
}

const creationImportOwnerSchema = new Schema(
  {
    runId: { type: String, required: true },
    stepIndex: { type: Number, required: true },
    planDigest: { type: String, required: true },
    creationKey: { type: String, required: true },
    valuesDigest: { type: String, required: true },
  },
  { _id: false },
);

const creationScopeSchema = new Schema(
  {
    authority: { type: String, enum: ['legacy', 'model'], required: true },
    anchorPageId: { type: Schema.Types.ObjectId, default: null },
    policyId: { type: Schema.Types.ObjectId, default: null },
    headRevision: { type: String, default: null },
    authorizationEpoch: { type: Number, default: null },
    manifestDigest: { type: String, default: null },
  },
  { _id: false },
);

/** Runtime sub-schema of `Page.creationReceipt`, exported for `page.ts` alone like the marker schema. */
export const creationReceiptSchema = new Schema(
  {
    creationId: { type: Schema.Types.ObjectId, required: true },
    actorKey: { type: String, required: true },
    command: { type: String, enum: ['pages.create', 'drafts.create', 'user-home', 'import.page.create'], required: true },
    requestedPath: { type: String, required: true },
    fingerprint: { type: String, required: true },
    seedRevisionId: { type: Schema.Types.ObjectId, required: true },
    seedStageId: { type: Schema.Types.ObjectId, required: true },
    initialGrant: { type: Number, required: true },
    initialGrantedUsers: { type: [Schema.Types.ObjectId], default: undefined },
    contentType: { type: String, enum: ['markdown', 'artifact'], required: true },
    scope: { type: creationScopeSchema, required: true },
    state: { type: String, enum: ['prepared', 'published', 'cancelled'], required: true },
    lastFencedBy: { type: Schema.Types.ObjectId, default: null },
    importOwner: { type: creationImportOwnerSchema, default: undefined },
  },
  { _id: false },
);

const isId = (value: unknown): value is Types.ObjectId =>
  typeof value === 'object' && value !== null && (value as { _bsontype?: unknown })._bsontype === 'ObjectId';
const isRecordValue = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const CREATION_COMMANDS: readonly CreationCommand[] = ['pages.create', 'drafts.create', 'user-home', 'import.page.create'];
const CREATION_STATES: readonly CreationReceiptState[] = ['prepared', 'published', 'cancelled'];

/** The import owner of a receipt: present on an import receipt, naming the run its actor key names, and on no other. */
function parseImportOwner(raw: Record<string, unknown>): CreationImportOwner | undefined | 'bad' {
  const owner = raw.importOwner;
  if (raw.command !== 'import.page.create') return owner === undefined || owner === null ? undefined : 'bad';
  if (!isRecordValue(owner)) return 'bad';
  const { runId, stepIndex, planDigest, creationKey, valuesDigest } = owner;
  if (
    typeof runId !== 'string' ||
    !/^[0-9a-f]{24}$/.test(runId) ||
    raw.actorKey !== `system-import:${runId}` ||
    typeof stepIndex !== 'number' ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    typeof planDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(planDigest) ||
    typeof creationKey !== 'string' ||
    creationKey.length === 0 ||
    typeof valuesDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(valuesDigest)
  ) {
    return 'bad';
  }
  return { runId, stepIndex, planDigest, creationKey, valuesDigest };
}

/**
 * The receipt a raw Page row carries: `null` when the row has none, `'malformed'` when it has one that cannot be
 * read. Every identity field must be present and typed — an incomplete identity is never treated as a receipt.
 */
export function parseCreationReceipt(row: Record<string, unknown>): CreationReceipt | null | 'malformed' {
  const raw = row.creationReceipt;
  if (raw === undefined || raw === null) return null;
  if (!isRecordValue(raw)) return 'malformed';
  const scope = raw.scope;
  if (!isRecordValue(scope)) return 'malformed';
  const nullableId = (value: unknown): Types.ObjectId | null | 'bad' => (value === null || value === undefined ? null : isId(value) ? value : 'bad');
  const nullableString = (value: unknown): string | null | 'bad' => (value === null || value === undefined ? null : typeof value === 'string' ? value : 'bad');
  const anchorPageId = nullableId(scope.anchorPageId);
  const policyId = nullableId(scope.policyId);
  const headRevision = nullableString(scope.headRevision);
  const manifestDigest = nullableString(scope.manifestDigest);
  const epoch = scope.authorizationEpoch ?? null;
  const lastFencedBy = nullableId(raw.lastFencedBy);
  const users = raw.initialGrantedUsers ?? [];
  const importOwner = parseImportOwner(raw);
  if (
    !isId(raw.creationId) ||
    typeof raw.actorKey !== 'string' ||
    raw.actorKey.length === 0 ||
    !CREATION_COMMANDS.includes(raw.command as CreationCommand) ||
    typeof raw.requestedPath !== 'string' ||
    !raw.requestedPath.startsWith('/') ||
    typeof raw.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(raw.fingerprint) ||
    !isId(raw.seedRevisionId) ||
    !isId(raw.seedStageId) ||
    typeof raw.initialGrant !== 'number' ||
    !Array.isArray(users) ||
    !users.every(isId) ||
    (raw.contentType !== 'markdown' && raw.contentType !== 'artifact') ||
    !CREATION_STATES.includes(raw.state as CreationReceiptState) ||
    (scope.authority !== 'legacy' && scope.authority !== 'model') ||
    anchorPageId === 'bad' ||
    policyId === 'bad' ||
    headRevision === 'bad' ||
    manifestDigest === 'bad' ||
    lastFencedBy === 'bad' ||
    importOwner === 'bad' ||
    (epoch !== null && typeof epoch !== 'number')
  ) {
    return 'malformed';
  }
  return {
    creationId: raw.creationId,
    actorKey: raw.actorKey,
    command: raw.command as CreationCommand,
    requestedPath: raw.requestedPath,
    fingerprint: raw.fingerprint,
    seedRevisionId: raw.seedRevisionId,
    seedStageId: raw.seedStageId,
    initialGrant: raw.initialGrant,
    initialGrantedUsers: users as Types.ObjectId[],
    contentType: raw.contentType,
    scope: {
      authority: scope.authority,
      anchorPageId,
      policyId,
      headRevision,
      authorizationEpoch: epoch as number | null,
      manifestDigest,
    },
    state: raw.state as CreationReceiptState,
    lastFencedBy,
    ...(importOwner ? { importOwner } : {}),
  };
}

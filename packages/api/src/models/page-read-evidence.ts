import type { Types } from 'mongoose';
import type { PageAccessTransition } from './access-components';
import { isObjectId } from './authorization-model-support';
import { STATUSES } from './page-visibility';

/**
 * The read evidence of a Page: the canonical decision evidence every authorization path normalizes a
 * Page row into, the extra conditions a read-level entry point applies on top of it, the same
 * conditions as a query clause, and the evidence captured from the raw row a hydrated document was
 * built from.
 *
 * Kept free of the Page model and the authorization service on purpose: the Page schema's pre-init
 * hook calls into this module while documents are being hydrated, and the service imports it as well,
 * so any edge back to either would put a cycle into module initialization.
 */

/** Canonical decision evidence: every unset legacy field folded into one representation. */
export type DecisionPageEvidence = {
  pageId: Types.ObjectId;
  redirectTo: string | null;
  effectiveAccessPolicyId: Types.ObjectId | null;
  accessGeneration: number;
  accessPolicyTransition: PageAccessTransition | null;
  status: 'wip' | 'published' | 'deleted' | 'deprecated' | 'draft' | 'renaming' | null;
  creator: Types.ObjectId | null;
  grant: 1 | 2 | 3 | 4 | null;
  grantedUsers: readonly Types.ObjectId[];
};

/** The Page fields a decision reads, as a projection: what every authorization path loads a Page row with. */
export const DECISION_PAGE_FIELDS = '_id path redirectTo effectiveAccessPolicyId accessGeneration accessPolicyTransition status creator grant grantedUsers';

/** An ObjectId from a bare id or a populated document; never from `String()`/JSON of an arbitrary value. */
export function extractId(ref: unknown): Types.ObjectId | null {
  if (isObjectId(ref)) return ref;
  if (typeof ref === 'object' && ref !== null && isObjectId((ref as { _id?: unknown })._id)) return (ref as { _id: Types.ObjectId })._id;
  return null;
}

const KNOWN_STATUS = new Set<string>(STATUSES);
type PageStatus = NonNullable<DecisionPageEvidence['status']>;

/**
 * Turn whatever a caller or the database hands over into canonical decision evidence, or `null` when
 * a value cannot be understood. An absent or `null` grant, status or creator is the legacy "unset"; an
 * unknown status, an out-of-range grant, or a user reference that is not an ObjectId is malformed and
 * must never be treated as access. `revision` / `currentRevision` are deliberately not part of it: a
 * save moves them without changing who may read.
 */
export function normalizeDecisionPageEvidence(input: Record<string, unknown>): DecisionPageEvidence | null {
  const pageId = extractId(input._id);
  if (!pageId) return null;

  const redirectTo = input.redirectTo ?? null;
  if (redirectTo !== null && typeof redirectTo !== 'string') return null;

  const policyRaw = input.effectiveAccessPolicyId ?? null;
  const effectiveAccessPolicyId = policyRaw === null ? null : extractId(policyRaw);
  if (policyRaw !== null && !effectiveAccessPolicyId) return null;

  const generationRaw = input.accessGeneration ?? 0;
  if (typeof generationRaw !== 'number' || !Number.isInteger(generationRaw) || generationRaw < 0) return null;

  const transitionRaw = input.accessPolicyTransition ?? null;
  if (transitionRaw !== null && (typeof transitionRaw !== 'object' || Array.isArray(transitionRaw))) return null;

  const statusRaw = input.status ?? null;
  if (statusRaw !== null && (typeof statusRaw !== 'string' || !KNOWN_STATUS.has(statusRaw))) return null;

  const creatorRaw = input.creator ?? null;
  const creator = creatorRaw === null ? null : extractId(creatorRaw);
  if (creatorRaw !== null && !creator) return null;

  const grantRaw = input.grant ?? null;
  if (grantRaw !== null && grantRaw !== 1 && grantRaw !== 2 && grantRaw !== 3 && grantRaw !== 4) return null;

  const usersRaw = input.grantedUsers ?? [];
  if (!Array.isArray(usersRaw)) return null;
  const grantedUsers: Types.ObjectId[] = [];
  for (const ref of usersRaw) {
    const id = extractId(ref);
    if (!id) return null;
    grantedUsers.push(id);
  }

  return {
    pageId,
    redirectTo,
    effectiveAccessPolicyId,
    accessGeneration: generationRaw,
    accessPolicyTransition: transitionRaw as PageAccessTransition | null,
    status: statusRaw as PageStatus | null,
    creator,
    grant: grantRaw as DecisionPageEvidence['grant'],
    grantedUsers,
  };
}

/**
 * The conditions a read-level entry point adds on top of normalized evidence: a non-public Page must
 * name its creator, and the access generation must be a safe integer (the normalizer accepts any
 * non-negative integer, which lets a Long the driver widened past 2^53 through).
 */
export function isReadEvidenceValid(evidence: DecisionPageEvidence): boolean {
  if (evidence.grant !== null && evidence.grant !== 1 && evidence.creator === null) return false;
  return Number.isSafeInteger(evidence.accessGeneration);
}

const nullish = (x: string) => ({ $in: [{ $type: x }, ['missing', 'null']] });
const isObjectIdExpr = (x: string) => ({ $eq: [{ $type: x }, 'objectId'] });
const nullishOrObjectId = (field: string) => ({ $or: [nullish(field), isObjectIdExpr(field)] });

/** A stored number of any BSON numeric type except Decimal128, checked by `check` only once the type is known. */
const numberField = (field: string, check: Record<string, unknown>) => ({
  $let: {
    vars: { x: field },
    in: {
      $cond: [nullish('$$x'), true, { $cond: [{ $and: [{ $isNumber: '$$x' }, { $ne: [{ $type: '$$x' }, 'decimal'] }] }, check, false] }],
    },
  },
});

/**
 * The query form of normalization plus `isReadEvidenceValid`, for rows as they sit in the collection. Every
 * type-dependent operator runs inside the branch of a `$cond` that has already checked the type, so a
 * malformed row evaluates to false instead of failing the query.
 */
export function buildReadEvidenceClause(): Record<string, unknown> {
  return {
    $expr: {
      $and: [
        isObjectIdExpr('$_id'),
        { $or: [nullish('$status'), { $and: [{ $eq: [{ $type: '$status' }, 'string'] }, { $in: ['$status', [...STATUSES]] }] }] },
        numberField('$grant', { $in: ['$$x', [1, 2, 3, 4]] }),
        { $cond: [{ $and: [{ $isNumber: '$grant' }, { $in: ['$grant', [2, 3, 4]] }] }, isObjectIdExpr('$creator'), true] },
        nullishOrObjectId('$creator'),
        {
          $cond: [
            nullish('$grantedUsers'),
            true,
            {
              $cond: [{ $isArray: '$grantedUsers' }, { $allElementsTrue: [{ $map: { input: '$grantedUsers', as: 'u', in: isObjectIdExpr('$$u') } }] }, false],
            },
          ],
        },
        { $or: [nullish('$redirectTo'), { $eq: [{ $type: '$redirectTo' }, 'string'] }] },
        nullishOrObjectId('$effectiveAccessPolicyId'),
        numberField('$accessGeneration', {
          $and: [{ $gte: ['$$x', 0] }, { $lte: ['$$x', Number.MAX_SAFE_INTEGER] }, { $eq: ['$$x', { $trunc: '$$x' }] }],
        }),
        { $or: [nullish('$accessPolicyTransition'), { $eq: [{ $type: '$accessPolicyTransition' }, 'object'] }] },
      ],
    },
  };
}

/**
 * Whether a row as it sits in the collection stores every reference as a bare ObjectId. The normalizer also
 * accepts `{ _id: ObjectId }`, the shape a reference takes once a fetched snapshot is populated; a stored row
 * never legitimately holds that shape, and the query clause refuses it, so a read decided on a raw row must
 * refuse it too or a point read would allow a row every listing drops.
 */
export function hasPersistedReferenceShape(raw: Record<string, unknown>): boolean {
  const bareOrNullish = (value: unknown) => value === undefined || value === null || isObjectId(value);
  if (!isObjectId(raw._id) || !bareOrNullish(raw.creator) || !bareOrNullish(raw.effectiveAccessPolicyId)) return false;
  const users = raw.grantedUsers;
  return users === undefined || users === null || (Array.isArray(users) && users.every(isObjectId));
}

/** Normalize a row read straight from the collection: a populated-looking reference is malformed there. */
function normalizePersistedPageEvidence(raw: Record<string, unknown>): DecisionPageEvidence | null {
  return hasPersistedReferenceShape(raw) ? normalizeDecisionPageEvidence(raw) : null;
}

/** Evidence captured from the raw row each hydrated document was built from; `null` means the row was malformed. */
const captured = new WeakMap<object, DecisionPageEvidence | null>();

/** Whether the raw row each hydrated document was built from stored `updatedAt` as a valid date. */
const capturedDatedRows = new WeakMap<object, boolean>();

/**
 * Whether a hydrated document's row stored a real date in `updatedAt`. Casting turns a stored string into a
 * `Date`, so the document alone cannot tell; `false` when nothing was captured for it.
 */
export function hasStoredUpdateDate(document: object): boolean {
  return capturedDatedRows.get(document) === true;
}

/**
 * Record the evidence of the raw row a document is being hydrated from, before casting, defaults or
 * population can change what the fields look like. A malformed row is recorded as `null`, so a later
 * read never falls back to the cast document.
 */
export function captureReadPageEvidence(document: object, raw: Record<string, unknown>): void {
  captured.set(document, normalizePersistedPageEvidence(raw));
  capturedDatedRows.set(document, raw.updatedAt instanceof Date && !Number.isNaN(raw.updatedAt.getTime()));
}

/** The read evidence of a snapshot: what was captured when it was hydrated, else the normalized snapshot itself. */
export function normalizeReadPageEvidence(input: Record<string, unknown>): DecisionPageEvidence | null {
  if (captured.has(input)) return captured.get(input) ?? null;
  return normalizeDecisionPageEvidence(input);
}

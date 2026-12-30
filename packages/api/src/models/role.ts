import type { Model } from 'mongoose';
import { model, Schema, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelError,
  AuthorizationModelValidationError,
  type AuthorizationReadBudget,
  applyReadBudget,
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  isObjectId,
  isRecord,
  RUNTIME_BRANDS,
  resolveLimit,
} from './authorization-model-support';
import { readAuthorizationOperationPrimary } from './authorization-operation';
import { isLowercaseObjectIdHex, objectIdHex, principalKeyOf } from './page-access-canonical';
import { readCurrentPolicyGrants } from './page-access-grant';
import { readPolicyHeadsByPrincipals } from './page-access-policy';
import { chunked } from './page-list-read-filter';
import type { PagePermissionLevel } from './page-permission-level';
import { hasRoleMembersPrimary } from './user-authorization-state';

const MODULE = 'role';

/** Active Roles are capped so the admin list and the evaluator's per-request Role reads stay bounded. */
export const MAX_ACTIVE_ROLES = 1024;
const ROLE_PAGE_LIMIT = 256;

/**
 * The administrative write that owns the Role right now. A `reserved` row is held by a pending operation;
 * `applied` carries that operation's own result, fixed by the same write that changed the Role, so a resumed
 * operation reports what it did rather than whatever the Role reads like later.
 */
interface RoleAdminWrite {
  operationId: Types.ObjectId;
  phase: 'reserved' | 'applied';
  result?: Record<string, unknown>;
}

interface RoleFields {
  normalizedName: string;
  displayName: string;
  description: string;
  color: string | null;
  order: number;
  membership: 'explicit' | 'implicit-all';
  protected: boolean;
  status: 'active' | 'inactive';
  createdAt: Date;
  adminWrite?: RoleAdminWrite | null;
  deactivatedByOperationId?: Types.ObjectId | null;
  stateRevision?: Types.ObjectId | null;
}

type RoleRow = RoleFields & { _id: Types.ObjectId };

/** A Role as the sanctioned reads hand it out: frozen, and only ever `active`. */
export type RoleSnapshot = Readonly<{
  _id: Types.ObjectId;
  displayName: string;
  normalizedName: string;
  membership: 'explicit' | 'implicit-all';
  protected: boolean;
  status: 'active';
  description: string;
  color: string | null;
  order: number;
  /** Issued anew by every write that changes the Role's attributes or status; `null` on a row no such write has touched since. */
  stateRevision: Types.ObjectId | null;
}>;

declare const roleDeactivationPermitBrand: unique symbol;
/** Issued only by a `clear` preflight; `deactivateRole` accepts nothing else, so a bare Role id cannot deactivate. */
export type RoleDeactivationPermit = Readonly<{ roleId: Types.ObjectId; readonly [roleDeactivationPermitBrand]: true }>;

/** A malformed or missing `everyone` Role. The code names the broken invariant; the message never carries Role names or row contents. */
export class RoleHealthError extends AuthorizationModelError {
  constructor(code: 'everyone-missing' | 'everyone-identity' | 'everyone-membership' | 'everyone-protected' | 'everyone-inactive') {
    super(code, `role health check failed: ${code}`);
  }
}

const roleSchema = new Schema<RoleFields>(
  {
    normalizedName: { type: String, required: true },
    displayName: { type: String, required: true },
    description: { type: String, default: '' },
    color: { type: String, default: null },
    order: { type: Number, default: 0 },
    membership: { type: String, enum: ['explicit', 'implicit-all'], required: true, default: 'explicit' },
    protected: { type: Boolean, required: true, default: false },
    status: { type: String, enum: ['active', 'inactive'], required: true, default: 'active' },
    createdAt: { type: Date, default: Date.now },
    adminWrite: { type: Schema.Types.Mixed, default: null },
    deactivatedByOperationId: { type: Schema.Types.ObjectId, default: null },
    stateRevision: { type: Schema.Types.ObjectId, default: null },
  },
  { autoIndex: false, autoCreate: false, minimize: false },
);
roleSchema.index({ normalizedName: 1 }, { unique: true });
roleSchema.index({ status: 1, order: 1 });

let compiled: Model<RoleFields> | undefined;

/** Lazy single compile: only this file's sanctioned APIs reach it, and the Model never leaves the closure. */
function compileRole(_crowi: Crowi) {
  compiled ??= model('Role', roleSchema) as unknown as Model<RoleFields>;
  return compiled;
}

/** The one identity function for Role names: create, rename and duplicate lookup all go through it. */
export function normalizeRoleName(displayName: string): string {
  return displayName.normalize('NFKC').trim().toLowerCase();
}

const isReservedNormalizedName = (normalized: string): boolean => normalized === '' || normalized === 'everyone' || normalized.startsWith('inactive:');

const tombstoneName = (roleId: Types.ObjectId): string => `inactive:${objectIdHex(roleId)}`;

function toSnapshot(row: RoleRow): RoleSnapshot {
  return Object.freeze({
    _id: row._id,
    displayName: row.displayName,
    normalizedName: row.normalizedName,
    membership: row.membership,
    protected: row.protected,
    status: 'active' as const,
    description: row.description ?? '',
    color: row.color ?? null,
    order: row.order ?? 0,
    stateRevision: row.stateRevision ?? null,
  });
}

export async function ensureRoleIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileRole(crowi), [{ key: { normalizedName: 1 }, unique: true }, { key: { status: 1, order: 1 } }]);
}

/** The `everyone` Role, read from the primary: a frozen snapshot, or `null` when absent or not active. */
export async function readEveryoneRole(crowi: Crowi): Promise<RoleSnapshot | null> {
  return guarded(MODULE, async () => {
    const row = await compileRole(crowi).findOne({ normalizedName: 'everyone', status: 'active' }).read('primary').lean<RoleRow | null>().exec();
    return row ? toSnapshot(row) : null;
  });
}

export interface ReadActiveRolesInput {
  ids?: readonly Types.ObjectId[];
  after?: Types.ObjectId;
  limit?: number;
}

/** Active Roles in `_id` order from the primary, one exclusive-cursor page at a time; `next` is `null` at the end. */
export async function readActiveRoles(
  crowi: Crowi,
  input: ReadActiveRolesInput = {},
  budget?: AuthorizationReadBudget,
): Promise<{ items: readonly RoleSnapshot[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: ROLE_PAGE_LIMIT, max: ROLE_PAGE_LIMIT });
  return guarded(
    MODULE,
    async () => {
      const idFilter: Record<string, unknown> = {};
      if (input.ids) idFilter.$in = [...input.ids];
      if (input.after) idFilter.$gt = input.after;
      const filter: Record<string, unknown> = { status: 'active' };
      if (Object.keys(idFilter).length > 0) filter._id = idFilter;
      const rows = await applyReadBudget(
        compileRole(crowi)
          .find(filter)
          .sort({ _id: 1 })
          .limit(limit + 1)
          .read('primary'),
        budget,
      )
        .lean<RoleRow[]>()
        .exec();
      const page = rows.slice(0, limit);
      const next = rows.length > limit ? page[page.length - 1]._id : null;
      return Object.freeze({ items: Object.freeze(page.map(toSnapshot)), next });
    },
    budget,
  );
}

/** Every active Role among `ids` (every active Role when `ids` is omitted), read page by page from the primary until the cursor ends. */
export async function readAllActiveRoles(crowi: Crowi, ids?: readonly Types.ObjectId[]): Promise<RoleSnapshot[]> {
  if (ids?.length === 0) return [];
  const roles: RoleSnapshot[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await readActiveRoles(crowi, { ids, after });
    roles.push(...page.items);
    after = page.next ?? undefined;
  } while (after);
  return roles;
}

export interface CreateRoleInput {
  displayName: string;
  description?: string;
  color?: string | null;
  order?: number;
}

export type CreateRoleResult = { kind: 'created'; role: RoleSnapshot } | { kind: 'duplicate-name' } | { kind: 'limit-exceeded' } | { kind: 'reserved-name' };

function assertPresentation(input: { description?: unknown; color?: unknown; order?: unknown }): void {
  if (input.description !== undefined && typeof input.description !== 'string')
    throw new AuthorizationModelValidationError(MODULE, 'description must be a string');
  if (input.color !== undefined && input.color !== null && typeof input.color !== 'string')
    throw new AuthorizationModelValidationError(MODULE, 'color must be a string or null');
  if (input.order !== undefined && (typeof input.order !== 'number' || !Number.isFinite(input.order)))
    throw new AuthorizationModelValidationError(MODULE, 'order must be a finite number');
}

/**
 * The only way an ordinary Role is created. A duplicate name is reported before the
 * active-Role cap so a caller learns about the collision even at the cap.
 */
export async function createRole(crowi: Crowi, input: CreateRoleInput): Promise<CreateRoleResult> {
  if (typeof input.displayName !== 'string') throw new AuthorizationModelValidationError(MODULE, 'displayName must be a string');
  assertPresentation(input);
  const normalized = normalizeRoleName(input.displayName);
  if (isReservedNormalizedName(normalized)) return { kind: 'reserved-name' };

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const duplicate = await Role.exists({ normalizedName: normalized }).read('primary');
    if (duplicate) return { kind: 'duplicate-name' as const };
    const active = await Role.countDocuments({ status: 'active' }, { limit: MAX_ACTIVE_ROLES }).read('primary');
    if (active >= MAX_ACTIVE_ROLES) return { kind: 'limit-exceeded' as const };
    try {
      const created = await Role.create({
        normalizedName: normalized,
        displayName: input.displayName,
        description: input.description ?? '',
        color: input.color ?? null,
        order: input.order ?? 0,
        membership: 'explicit',
        protected: false,
        status: 'active',
        stateRevision: new Types.ObjectId(),
      });
      return { kind: 'created' as const, role: toSnapshot(created.toObject() as RoleRow) };
    } catch (err) {
      // The unique index closes the window the duplicate read above leaves; the
      // error is mapped by code alone so no Role name or collision value escapes.
      if (isDuplicateKeyError(err)) return { kind: 'duplicate-name' as const };
      throw err;
    }
  });
}

export interface RenameRoleInput {
  roleId: Types.ObjectId;
  expectedNormalizedName: string;
  displayName: string;
}

export type RenameRoleResult =
  | { kind: 'renamed' }
  | { kind: 'duplicate-name' }
  | { kind: 'reserved-name' }
  | { kind: 'stale-identity' }
  | { kind: 'protected' }
  | { kind: 'inactive' }
  | { kind: 'missing' };

/** Rename an active ordinary Role, compare-and-setting on the identity the caller read. */
export async function renameRole(crowi: Crowi, input: RenameRoleInput): Promise<RenameRoleResult> {
  if (typeof input.displayName !== 'string') throw new AuthorizationModelValidationError(MODULE, 'displayName must be a string');
  const normalized = normalizeRoleName(input.displayName);
  if (isReservedNormalizedName(normalized)) return { kind: 'reserved-name' };

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const classify = async (): Promise<RenameRoleResult> => {
      const row = await Role.findById(input.roleId).read('primary').lean<RoleRow | null>().exec();
      if (!row) return { kind: 'missing' };
      if (row.protected) return { kind: 'protected' };
      if (row.status !== 'active') return { kind: 'inactive' };
      return { kind: 'stale-identity' };
    };

    const duplicate = await Role.exists({ normalizedName: normalized, _id: { $ne: input.roleId } }).read('primary');
    if (duplicate) return { kind: 'duplicate-name' };
    try {
      const result = await Role.updateOne(
        { _id: input.roleId, protected: false, status: 'active', normalizedName: input.expectedNormalizedName },
        { $set: { displayName: input.displayName, normalizedName: normalized, stateRevision: new Types.ObjectId() } },
      );
      if (result.matchedCount === 1) return { kind: 'renamed' };
    } catch (err) {
      if (isDuplicateKeyError(err)) return { kind: 'duplicate-name' };
      throw err;
    }
    return classify();
  });
}

export interface UpdateRolePresentationInput {
  roleId: Types.ObjectId;
  description?: string;
  color?: string | null;
  order?: number;
}

/** Presentation fields only: description, color and order. Identity, membership rule, protection and status are not accepted. */
export async function updateRolePresentation(crowi: Crowi, input: UpdateRolePresentationInput): Promise<{ kind: 'updated' | 'missing' | 'inactive' }> {
  assertPresentation(input);
  const set: Record<string, unknown> = {};
  if (input.description !== undefined) set.description = input.description;
  if (input.color !== undefined) set.color = input.color;
  if (input.order !== undefined) set.order = input.order;
  if (Object.keys(set).length > 0) set.stateRevision = new Types.ObjectId();

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const filter = { _id: input.roleId, status: 'active' as const };
    const result =
      Object.keys(set).length > 0 ? await Role.updateOne(filter, { $set: set }) : { matchedCount: (await Role.exists(filter).read('primary')) ? 1 : 0 };
    if (result.matchedCount === 1) return { kind: 'updated' as const };
    const row = await Role.findById(input.roleId).select('status').read('primary').lean<{ status: string } | null>().exec();
    return { kind: row ? ('inactive' as const) : ('missing' as const) };
  });
}

export type RoleDeactivationPreflight =
  | { kind: 'clear'; permit: RoleDeactivationPermit }
  | {
      kind: 'in-use';
      policies: readonly Readonly<{ policyId: Types.ObjectId; anchorPageId: Types.ObjectId | null; level: PagePermissionLevel }>[];
      members: boolean;
    }
  | { kind: 'protected' | 'missing' | 'already-inactive' };

/**
 * Classify a Role for deactivation on the primary. Every current policy head that
 * references the Role blocks it whatever the level, and so does any actor snapshot
 * that still lists it; the display-only member count never counts as a blocker.
 * Only a `clear` result carries the permit `deactivateRole` needs, and the permit is
 * not durable: a resumed operation preflights again.
 */
export async function preflightRoleDeactivation(crowi: Crowi, roleId: Types.ObjectId): Promise<RoleDeactivationPreflight> {
  const row = await guarded(MODULE, () => compileRole(crowi).findById(roleId).read('primary').lean<RoleRow | null>().exec());
  if (!row) return { kind: 'missing' };
  if (row.protected) return { kind: 'protected' };
  if (row.status !== 'active') return { kind: 'already-inactive' };

  const principalId = objectIdHex(roleId);
  const key = principalKeyOf({ principalType: 'role', principalId });
  const policies: { policyId: Types.ObjectId; anchorPageId: Types.ObjectId | null; level: PagePermissionLevel }[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await readPolicyHeadsByPrincipals(crowi, { principalKeys: [key], after });
    for (const head of page.items) {
      const bindings = await readCurrentPolicyGrants(crowi, head);
      const binding = bindings.find((b) => b.principalType === 'role' && b.principalId === principalId);
      if (binding) policies.push({ policyId: head._id, anchorPageId: head.anchorPageId, level: binding.level });
    }
    after = page.next ?? undefined;
  } while (after);

  const members = await hasRoleMembersPrimary(crowi, roleId);
  if (policies.length > 0 || members) return { kind: 'in-use', policies: Object.freeze(policies.map((p) => Object.freeze(p))), members };
  const permit = Object.freeze({ roleId, [RUNTIME_BRANDS.roleDeactivationPermit]: true }) as unknown as RoleDeactivationPermit;
  return { kind: 'clear', permit };
}

/**
 * Turn an ordinary active Role inactive in a single compare-and-set that also moves its
 * normalized name into the tombstone namespace, so the name is reusable by a new Role
 * with a new id while the row, id and display name survive as an audit reference.
 * Inactive is terminal: there is no reactivation and no physical delete.
 *
 * Only the operation holding the Role's administrative reservation can do it, and the
 * tombstone records that operation, so a resumed delete recognizes its own tombstone and
 * a losing delete never mistakes another's for its own.
 */
export async function deactivateRole(
  crowi: Crowi,
  input: { permit: RoleDeactivationPermit; operationId: Types.ObjectId; expectedStateRevision?: Types.ObjectId | null },
): Promise<{ kind: 'deactivated' | 'already-inactive' | 'protected' | 'missing' | 'not-reserved' | 'stale-revision' }> {
  assertRuntimeBrand(MODULE, input?.permit, RUNTIME_BRANDS.roleDeactivationPermit, 'deactivation permit');
  if (!isObjectId(input.operationId)) throw new AuthorizationModelValidationError(MODULE, 'operationId must be an ObjectId');
  const roleId = input.permit.roleId;
  const operationId = input.operationId;
  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const result = await Role.updateOne(
      {
        _id: roleId,
        protected: false,
        status: 'active',
        'adminWrite.operationId': operationId,
        'adminWrite.phase': 'reserved',
        ...stateRevisionFilter(input.expectedStateRevision),
      },
      {
        $set: {
          status: 'inactive',
          normalizedName: tombstoneName(roleId),
          deactivatedByOperationId: operationId,
          stateRevision: new Types.ObjectId(),
          adminWrite: { operationId, phase: 'applied', result: { roleId: objectIdHex(roleId), status: 'inactive' } },
        },
      },
    );
    if (result.matchedCount === 1) return { kind: 'deactivated' as const };
    const row = await Role.findById(roleId).read('primary').lean<RoleRow | null>().exec();
    if (!row) return { kind: 'missing' as const };
    if (row.protected) return { kind: 'protected' as const };
    if (row.status !== 'active') return { kind: 'already-inactive' as const };
    if (revisionMismatch(row, input.expectedStateRevision)) return { kind: 'stale-revision' as const };
    return { kind: 'not-reserved' as const };
  });
}

/** A Role as an administrative operation reports it: plain, hex id, only ever `active`. */
export type AdminRoleResult = {
  id: string;
  displayName: string;
  normalizedName: string;
  description: string;
  color: string | null;
  order: number;
  membership: 'explicit' | 'implicit-all';
  protected: boolean;
  status: 'active';
};

const toAdminRoleResult = (
  row: Pick<RoleRow, '_id' | 'displayName' | 'normalizedName' | 'description' | 'color' | 'order' | 'membership' | 'protected'>,
): AdminRoleResult => ({
  id: objectIdHex(row._id),
  displayName: row.displayName,
  normalizedName: row.normalizedName,
  description: row.description ?? '',
  color: row.color ?? null,
  order: row.order ?? 0,
  membership: row.membership,
  protected: row.protected,
  status: 'active',
});

const ownsAdminWrite = (adminWrite: RoleAdminWrite | null | undefined, operationId: Types.ObjectId): boolean =>
  isRecord(adminWrite) && isObjectId(adminWrite.operationId) && adminWrite.operationId.equals(operationId);

/** Whether the operation that holds a reservation has finished, read from the primary. A missing operation is not finished: it can never release, so nobody may take its place. */
async function holderIsTerminal(crowi: Crowi, adminWrite: RoleAdminWrite): Promise<boolean> {
  if (!isObjectId(adminWrite.operationId)) return false;
  const holder = await readAuthorizationOperationPrimary(crowi, adminWrite.operationId);
  return holder !== null && holder.state !== 'pending';
}

async function readAdminWriteRow(crowi: Crowi, roleId: Types.ObjectId) {
  return compileRole(crowi)
    .findById(roleId)
    .select('status protected adminWrite deactivatedByOperationId')
    .read('primary')
    .lean<Pick<RoleRow, '_id' | 'status' | 'protected' | 'adminWrite' | 'deactivatedByOperationId'> | null>()
    .exec();
}

/**
 * Whether `operationId` could take the Role's administrative reservation now, without writing: its own
 * reservation, no reservation, or one held by a finished operation are `ready`; a pending holder, or a holder
 * whose operation no longer exists, is `busy`. A lease expiring never frees a reservation on its own.
 */
export async function checkRoleAdminWriteAvailability(crowi: Crowi, input: { roleId: Types.ObjectId; operationId: Types.ObjectId }): Promise<'ready' | 'busy'> {
  return guarded(MODULE, async () => {
    const row = await readAdminWriteRow(crowi, input.roleId);
    const adminWrite = row?.adminWrite ?? null;
    if (!row || !isRecord(adminWrite)) return 'ready';
    if (ownsAdminWrite(adminWrite, input.operationId)) return 'ready';
    return (await holderIsTerminal(crowi, adminWrite)) ? 'ready' : 'busy';
  });
}

/**
 * Take the Role's administrative reservation for `operationId`: a compare-and-set on the active Role and on
 * the reservation last read, which may replace a previous holder only once that holder is known to be
 * finished. Resuming an operation that already holds it is `reserved` again.
 */
export async function reserveRoleAdminWrite(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; operationId: Types.ObjectId },
): Promise<'reserved' | 'busy' | 'inactive' | 'missing'> {
  if (!isObjectId(input.operationId)) throw new AuthorizationModelValidationError(MODULE, 'operationId must be an ObjectId');
  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await readAdminWriteRow(crowi, input.roleId);
      if (!row) return 'missing';
      if (row.status !== 'active') return 'inactive';
      const adminWrite = row.adminWrite ?? null;
      if (ownsAdminWrite(adminWrite, input.operationId)) return 'reserved';
      if (isRecord(adminWrite) && !(await holderIsTerminal(crowi, adminWrite))) return 'busy';
      const previous = isRecord(adminWrite) ? { 'adminWrite.operationId': adminWrite.operationId } : { adminWrite: null };
      const result = await Role.updateOne(
        { _id: input.roleId, status: 'active', ...previous },
        { $set: { adminWrite: { operationId: input.operationId, phase: 'reserved' } } },
      );
      if (result.matchedCount === 1) return 'reserved';
    }
    return 'busy';
  });
}

/** Give back a reservation this operation took but never used: only its own, and only while nothing was applied under it. */
export async function releaseRoleAdminReservation(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; operationId: Types.ObjectId },
): Promise<'released' | 'not-held'> {
  return guarded(MODULE, async () => {
    const result = await compileRole(crowi).updateOne(
      { _id: input.roleId, 'adminWrite.operationId': input.operationId, 'adminWrite.phase': 'reserved' },
      { $set: { adminWrite: null } },
    );
    return result.matchedCount === 1 ? 'released' : 'not-held';
  });
}

export type RoleAdminWriteEvidence =
  | { kind: 'absent' }
  | { kind: 'reserved' }
  | { kind: 'applied'; result: Readonly<Record<string, unknown>> }
  | { kind: 'foreign' }
  | { kind: 'corrupt' };

/** This operation's own receipt on the Role, from the primary. Another operation's receipt is `foreign`, never a result of this one. */
export async function readRoleAdminWriteEvidence(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; operationId: Types.ObjectId },
): Promise<RoleAdminWriteEvidence> {
  return guarded(MODULE, async () => {
    const row = await readAdminWriteRow(crowi, input.roleId);
    const adminWrite = row?.adminWrite ?? null;
    if (!row || adminWrite === null) return { kind: 'absent' as const };
    if (!isRecord(adminWrite) || !isObjectId(adminWrite.operationId)) return { kind: 'corrupt' as const };
    if (!adminWrite.operationId.equals(input.operationId)) return { kind: 'foreign' as const };
    if (adminWrite.phase === 'reserved') return { kind: 'reserved' as const };
    if (adminWrite.phase === 'applied' && isRecord(adminWrite.result)) return { kind: 'applied' as const, result: Object.freeze({ ...adminWrite.result }) };
    return { kind: 'corrupt' as const };
  });
}

export type RoleDeactivationState = { kind: 'active' } | { kind: 'missing' } | { kind: 'inactive'; deactivatedByOperationId: Types.ObjectId | null };

/** Whether a Role exists, and for an inactive one which operation made its tombstone (`null` for one no operation owns). */
export async function readRoleDeactivationState(crowi: Crowi, roleId: Types.ObjectId): Promise<RoleDeactivationState> {
  return guarded(MODULE, async () => {
    const row = await readAdminWriteRow(crowi, roleId);
    if (!row) return { kind: 'missing' as const };
    if (row.status === 'active') return { kind: 'active' as const };
    return { kind: 'inactive' as const, deactivatedByOperationId: isObjectId(row.deactivatedByOperationId) ? row.deactivatedByOperationId : null };
  });
}

export type RoleWriteValues = { displayName?: string; description?: string; color?: string | null; order?: number };

export type ApplyRoleWriteInput =
  // `stateRevision` and `createdAt` are the data import's planned values; an ordinary create issues its own.
  | { action: 'create'; roleId: Types.ObjectId; values: RoleWriteValues & { displayName: string }; stateRevision?: Types.ObjectId; createdAt?: Date }
  | {
      action: 'update';
      roleId: Types.ObjectId;
      expectedNormalizedName?: string;
      /** A plan's captured `stateRevision` (`null` for a row that never had one); omitted by a raw write, which then compares nothing. */
      expectedStateRevision?: Types.ObjectId | null;
      values: RoleWriteValues;
    }
  | { action: 'external-key.set' | 'external-key.unset' | 'external-key.label'; roleId: Types.ObjectId; receipt: Record<string, unknown> };

export type ApplyRoleWriteResult =
  | { kind: 'applied'; result: Readonly<Record<string, unknown>> }
  | {
      kind: 'duplicate-name' | 'limit-exceeded' | 'reserved-name' | 'stale-identity' | 'stale-revision' | 'protected' | 'inactive' | 'missing' | 'not-reserved';
    };

/**
 * Apply one administrative Role write for `operationId` and fix its result in the same write. A create is
 * one insert of the operation's pre-chosen id; an update (rename and presentation together) is one
 * compare-and-set on the operation's reservation; an external-key action records the pair receipt the key
 * owner already stored. Running it again after a crash returns the result fixed the first time.
 */
export async function applyRoleWrite(crowi: Crowi, input: { operationId: Types.ObjectId; intent: ApplyRoleWriteInput }): Promise<ApplyRoleWriteResult> {
  const { operationId, intent } = input;
  if (!isObjectId(operationId) || !isObjectId(intent?.roleId)) throw new AuthorizationModelValidationError(MODULE, 'ids must be ObjectIds');
  if (intent.action === 'create') return applyRoleCreate(crowi, operationId, intent);
  if (intent.action === 'update') return applyRoleUpdate(crowi, operationId, intent);
  return applyRoleExternalKeyReceipt(crowi, operationId, intent);
}

const appliedReceipt = (row: Pick<RoleRow, 'adminWrite'> | null, operationId: Types.ObjectId): ApplyRoleWriteResult | null => {
  const adminWrite = row?.adminWrite ?? null;
  if (ownsAdminWrite(adminWrite, operationId) && adminWrite?.phase === 'applied' && isRecord(adminWrite.result)) {
    return { kind: 'applied', result: Object.freeze({ ...adminWrite.result }) };
  }
  return null;
};

async function applyRoleCreate(
  crowi: Crowi,
  operationId: Types.ObjectId,
  intent: Extract<ApplyRoleWriteInput, { action: 'create' }>,
): Promise<ApplyRoleWriteResult> {
  const values = intent.values;
  if (typeof values?.displayName !== 'string') throw new AuthorizationModelValidationError(MODULE, 'displayName must be a string');
  assertPresentation(values);
  const normalized = normalizeRoleName(values.displayName);
  if (isReservedNormalizedName(normalized)) return { kind: 'reserved-name' };

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const existing = await Role.findById(intent.roleId).read('primary').lean<RoleRow | null>().exec();
    if (existing) return appliedReceipt(existing, operationId) ?? { kind: 'not-reserved' as const };
    if (await Role.exists({ normalizedName: normalized }).read('primary')) return { kind: 'duplicate-name' as const };
    const active = await Role.countDocuments({ status: 'active' }, { limit: MAX_ACTIVE_ROLES }).read('primary');
    if (active >= MAX_ACTIVE_ROLES) return { kind: 'limit-exceeded' as const };

    const fields = {
      normalizedName: normalized,
      displayName: values.displayName,
      description: values.description ?? '',
      color: values.color ?? null,
      order: values.order ?? 0,
      membership: 'explicit' as const,
      protected: false,
    };
    const result = toAdminRoleResult({ _id: intent.roleId, ...fields });
    try {
      await Role.collection.insertOne({
        _id: intent.roleId,
        ...fields,
        status: 'active',
        createdAt: intent.createdAt ?? new Date(),
        adminWrite: { operationId, phase: 'applied', result },
        deactivatedByOperationId: null,
        stateRevision: intent.stateRevision ?? new Types.ObjectId(),
      });
      return { kind: 'applied' as const, result: Object.freeze({ ...result }) };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      // The same id already inserted by this operation is its own replay; anything else holds the name.
      const reread = await Role.findById(intent.roleId).read('primary').lean<RoleRow | null>().exec();
      return appliedReceipt(reread, operationId) ?? { kind: 'duplicate-name' as const };
    }
  });
}

/** `undefined` compares nothing; `null` matches a row without a revision (a row written before the field existed). */
const stateRevisionFilter = (expected: Types.ObjectId | null | undefined): Record<string, unknown> =>
  expected === undefined ? {} : { stateRevision: expected === null ? { $in: [null] } : expected };

const revisionMismatch = (row: Pick<RoleRow, 'stateRevision'>, expected: Types.ObjectId | null | undefined): boolean => {
  if (expected === undefined) return false;
  const current = row.stateRevision ?? null;
  return expected === null ? current !== null : current === null || !current.equals(expected);
};

async function applyRoleUpdate(
  crowi: Crowi,
  operationId: Types.ObjectId,
  intent: Extract<ApplyRoleWriteInput, { action: 'update' }>,
): Promise<ApplyRoleWriteResult> {
  const values = intent.values ?? {};
  if (values.displayName !== undefined && typeof values.displayName !== 'string')
    throw new AuthorizationModelValidationError(MODULE, 'displayName must be a string');
  assertPresentation(values);
  const renaming = values.displayName !== undefined;
  if (renaming && typeof intent.expectedNormalizedName !== 'string')
    throw new AuthorizationModelValidationError(MODULE, 'a rename needs the expected identity');
  const normalized = renaming ? normalizeRoleName(values.displayName as string) : null;
  if (normalized !== null && isReservedNormalizedName(normalized)) return { kind: 'reserved-name' };

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const classify = async (): Promise<ApplyRoleWriteResult> => {
      const row = await Role.findById(intent.roleId).read('primary').lean<RoleRow | null>().exec();
      const replay = appliedReceipt(row, operationId);
      if (replay) return replay;
      if (!row) return { kind: 'missing' };
      if (row.status !== 'active') return { kind: 'inactive' };
      if (renaming && row.protected) return { kind: 'protected' };
      if (renaming && row.normalizedName !== intent.expectedNormalizedName) return { kind: 'stale-identity' };
      if (revisionMismatch(row, intent.expectedStateRevision)) return { kind: 'stale-revision' };
      return { kind: 'not-reserved' };
    };

    const row = await Role.findById(intent.roleId).read('primary').lean<RoleRow | null>().exec();
    const replay = appliedReceipt(row, operationId);
    if (replay) return replay;
    if (!row) return { kind: 'missing' as const };
    if (row.status !== 'active') return { kind: 'inactive' as const };
    if (!ownsAdminWrite(row.adminWrite, operationId) || row.adminWrite?.phase !== 'reserved') return { kind: 'not-reserved' as const };
    if (renaming && row.protected) return { kind: 'protected' as const };
    if (renaming && row.normalizedName !== intent.expectedNormalizedName) return { kind: 'stale-identity' as const };
    if (revisionMismatch(row, intent.expectedStateRevision)) return { kind: 'stale-revision' as const };
    if (normalized !== null && (await Role.exists({ normalizedName: normalized, _id: { $ne: intent.roleId } }).read('primary'))) {
      return { kind: 'duplicate-name' as const };
    }

    const set: Record<string, unknown> = {};
    if (renaming) {
      set.displayName = values.displayName;
      set.normalizedName = normalized;
    }
    if (values.description !== undefined) set.description = values.description;
    if (values.color !== undefined) set.color = values.color;
    if (values.order !== undefined) set.order = values.order;
    const result = toAdminRoleResult({ ...row, ...set } as RoleRow);
    if (Object.keys(set).length > 0) set.stateRevision = new Types.ObjectId();
    set.adminWrite = { operationId, phase: 'applied', result };

    try {
      const written = await Role.updateOne(
        {
          _id: intent.roleId,
          status: 'active',
          'adminWrite.operationId': operationId,
          'adminWrite.phase': 'reserved',
          ...(renaming ? { normalizedName: intent.expectedNormalizedName } : {}),
          ...stateRevisionFilter(intent.expectedStateRevision),
        },
        { $set: set },
      );
      if (written.matchedCount === 1) return { kind: 'applied' as const, result: Object.freeze({ ...result }) };
    } catch (err) {
      if (isDuplicateKeyError(err)) return { kind: 'duplicate-name' as const };
      throw err;
    }
    return classify();
  });
}

async function applyRoleExternalKeyReceipt(
  crowi: Crowi,
  operationId: Types.ObjectId,
  intent: Extract<ApplyRoleWriteInput, { receipt: Record<string, unknown> }>,
): Promise<ApplyRoleWriteResult> {
  if (!isRecord(intent.receipt)) throw new AuthorizationModelValidationError(MODULE, 'receipt must be an object');
  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const written = await Role.updateOne(
      { _id: intent.roleId, status: 'active', 'adminWrite.operationId': operationId, 'adminWrite.phase': 'reserved' },
      { $set: { adminWrite: { operationId, phase: 'applied', result: { ...intent.receipt } } } },
    );
    if (written.matchedCount === 1) return { kind: 'applied' as const, result: Object.freeze({ ...intent.receipt }) };
    const row = await Role.findById(intent.roleId).read('primary').lean<RoleRow | null>().exec();
    const replay = appliedReceipt(row, operationId);
    if (replay) return replay;
    if (!row) return { kind: 'missing' as const };
    if (row.status !== 'active') return { kind: 'inactive' as const };
    return { kind: 'not-reserved' as const };
  });
}

export type ImportRoleCreationRow = Readonly<{
  normalizedName: string;
  displayName: string;
  description: string;
  color: string | null;
  order: number;
  membership: string;
  protected: boolean;
  status: string;
  createdAt: Date | null;
  stateRevision: Types.ObjectId | null;
  deactivatedByOperationId: Types.ObjectId | null;
  adminWrite: Readonly<{ operationId: Types.ObjectId; phase: string }> | null;
}>;

/**
 * What the data import judges a planned Role create against, from the primary: the row under the planned id, if any,
 * and the three ordinary create refusals (reserved name, name in use, active-Role cap). Read-only.
 */
export async function readImportRoleCreation(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; normalizedName: string },
): Promise<{ row: ImportRoleCreationRow | null; reservedName: boolean; nameTaken: boolean; atCapacity: boolean }> {
  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const row = await Role.findById(input.roleId).read('primary').lean<RoleRow | null>().exec();
    const nameTaken = (await Role.exists({ normalizedName: input.normalizedName, _id: { $ne: input.roleId } }).read('primary')) != null;
    const active = await Role.countDocuments({ status: 'active' }, { limit: MAX_ACTIVE_ROLES }).read('primary');
    const adminWrite = row?.adminWrite ?? null;
    return {
      row: row
        ? Object.freeze({
            normalizedName: row.normalizedName,
            displayName: row.displayName,
            description: row.description ?? '',
            color: row.color ?? null,
            order: row.order ?? 0,
            membership: row.membership,
            protected: row.protected,
            status: row.status,
            createdAt: row.createdAt ?? null,
            stateRevision: row.stateRevision ?? null,
            deactivatedByOperationId: row.deactivatedByOperationId ?? null,
            adminWrite:
              isRecord(adminWrite) && isObjectId(adminWrite.operationId)
                ? Object.freeze({ operationId: adminWrite.operationId, phase: String(adminWrite.phase) })
                : null,
          })
        : null,
      reservedName: isReservedNormalizedName(input.normalizedName),
      nameTaken,
      atCapacity: active >= MAX_ACTIVE_ROLES,
    };
  });
}

export type EnsureEveryoneRoleResult = { kind: 'inserted' | 'concurrent' | 'existing'; roleId: Types.ObjectId };

interface EveryoneHealthRow {
  _id: Types.ObjectId;
  normalizedName?: string;
  membership?: string;
  protected?: boolean;
  status?: string;
}

function assertEveryoneHealthy(row: EveryoneHealthRow | null): asserts row is EveryoneHealthRow {
  if (!row) throw new RoleHealthError('everyone-missing');
  if (row.normalizedName !== 'everyone') throw new RoleHealthError('everyone-identity');
  if (row.membership !== 'implicit-all') throw new RoleHealthError('everyone-membership');
  if (row.protected !== true) throw new RoleHealthError('everyone-protected');
  if (row.status !== 'active') throw new RoleHealthError('everyone-inactive');
}

/**
 * The row that claims to be `everyone`, from the primary. Looking up by name alone would treat a row whose name
 * was damaged as absent and mint a second protected `everyone`; any row that carries an `everyone`-only marker is
 * a candidate, and it must be exactly one.
 */
async function readEveryoneCandidate(crowi: Crowi): Promise<EveryoneHealthRow | null> {
  const candidates = (await compileRole(crowi)
    .collection.find({ $or: [{ normalizedName: 'everyone' }, { protected: true }, { membership: 'implicit-all' }] }, { readPreference: 'primary' })
    .limit(2)
    .toArray()) as EveryoneHealthRow[];
  if (candidates.length > 1) throw new RoleHealthError('everyone-identity');
  return candidates[0] ?? null;
}

/**
 * Boot-only, fixed-effect creation of the protected `everyone` Role. It takes no name,
 * metadata or status: the only effect a caller can select is convergence on the
 * canonical row. It never repairs a malformed row — it stops boot with a sanitized
 * health error — and every caller returns the `_id` from the primary re-read rather than
 * from a local candidate, so racing boots agree on one identity.
 */
export async function ensureEveryoneRoleAtBoot(crowi: Crowi): Promise<EnsureEveryoneRoleResult> {
  return guarded(MODULE, async () => {
    const collection = compileRole(crowi).collection;
    const first = await readEveryoneCandidate(crowi);
    if (first) {
      assertEveryoneHealthy(first);
      return { kind: 'existing' as const, roleId: first._id };
    }

    let kind: 'inserted' | 'concurrent';
    try {
      const result = await collection.updateOne(
        { normalizedName: 'everyone' },
        {
          $setOnInsert: {
            normalizedName: 'everyone',
            displayName: 'everyone',
            description: '',
            color: null,
            order: 0,
            membership: 'implicit-all',
            protected: true,
            status: 'active',
            createdAt: new Date(),
            stateRevision: new Types.ObjectId(),
          },
        },
        { upsert: true },
      );
      kind = result.upsertedCount === 1 ? 'inserted' : 'concurrent';
    } catch (err) {
      // A rare collision on another unique index resolves to the same
      // classification: someone else won, and the primary re-read decides.
      if (!isDuplicateKeyError(err)) throw err;
      kind = 'concurrent';
    }

    const row = await readEveryoneCandidate(crowi);
    assertEveryoneHealthy(row);
    return { kind, roleId: row._id };
  });
}

/** The healthy `everyone` Role's id, or `null` when it is missing or malformed. Read-only: nothing is repaired or created. */
export async function readImportEveryoneHealth(crowi: Crowi): Promise<string | null> {
  return guarded(MODULE, async () => {
    try {
      const row = await readEveryoneCandidate(crowi);
      assertEveryoneHealthy(row);
      return objectIdHex(row._id);
    } catch (err) {
      if (err instanceof RoleHealthError) return null;
      throw err;
    }
  });
}

const IMPORT_QUERY_CHUNK = 200;

/** A stored Role row an import cannot build on; a missing field and a wrong one are told apart per field. */
function isDamagedRoleRow(row: Record<string, unknown>): boolean {
  const { status, membership, displayName, normalizedName, description, color, order } = row;
  if (status !== 'active' && status !== 'inactive') return true;
  if (membership !== 'explicit' && membership !== 'implicit-all') return true;
  if (typeof row.protected !== 'boolean') return true;
  if (typeof displayName !== 'string' || typeof normalizedName !== 'string') return true;
  if (description !== undefined && typeof description !== 'string') return true;
  if (color !== undefined && color !== null && typeof color !== 'string') return true;
  if (order !== undefined && !Number.isFinite(order)) return true;
  return status === 'active' && normalizedName !== normalizeRoleName(displayName);
}

/**
 * What a data import plan needs to know about the Roles already here: which planned ids and names are used, how
 * many Roles are active, and which rows under the planned ids are damaged. `names` are normalized names.
 */
export async function readImportRolePlanFacts(
  crowi: Crowi,
  input: { ids: readonly string[]; names: readonly string[] },
): Promise<{ occupiedIds: string[]; occupiedNormalizedNames: string[]; activeCount: number; invalidRoleIds: string[] }> {
  if (!Array.isArray(input?.ids) || !input.ids.every(isLowercaseObjectIdHex))
    throw new AuthorizationModelValidationError(MODULE, 'ids must be lowercase ObjectId hex strings');
  if (!Array.isArray(input.names) || !input.names.every((name) => typeof name === 'string'))
    throw new AuthorizationModelValidationError(MODULE, 'names must be strings');

  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const occupiedIds: string[] = [];
    const invalidRoleIds: string[] = [];
    for (const ids of chunked([...new Set(input.ids)], IMPORT_QUERY_CHUNK)) {
      const rows = await Role.find({ _id: { $in: ids } })
        .read('primary')
        .lean<(Record<string, unknown> & { _id: Types.ObjectId })[]>()
        .exec();
      for (const row of rows) {
        occupiedIds.push(objectIdHex(row._id));
        if (isDamagedRoleRow(row)) invalidRoleIds.push(objectIdHex(row._id));
      }
    }

    const occupiedNames = new Set<string>();
    for (const names of chunked([...new Set(input.names)], IMPORT_QUERY_CHUNK)) {
      const rows = await Role.find({ normalizedName: { $in: names } })
        .select('normalizedName')
        .read('primary')
        .lean<{ normalizedName: unknown }[]>()
        .exec();
      for (const row of rows) if (typeof row.normalizedName === 'string') occupiedNames.add(row.normalizedName);
    }

    const activeCount = await Role.countDocuments({ status: 'active' }).read('primary');
    return {
      occupiedIds: occupiedIds.sort(),
      occupiedNormalizedNames: [...occupiedNames].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
      activeCount,
      invalidRoleIds: invalidRoleIds.sort(),
    };
  });
}

/** How an imported display name reads as a Role name. Duplicates and the active-Role cap are not judged here. */
export function normalizeImportRoleCandidate(displayName: string): { normalizedName: string; reserved: boolean; validPresentation: boolean } {
  const normalizedName = normalizeRoleName(displayName);
  const bytes = Buffer.byteLength(displayName, 'utf8');
  return {
    normalizedName,
    reserved: isReservedNormalizedName(normalizedName),
    validPresentation: bytes >= 1 && bytes <= 256 && !/[\p{Cc}\p{Cf}]/u.test(displayName),
  };
}

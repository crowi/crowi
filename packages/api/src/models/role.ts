import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelError,
  AuthorizationModelValidationError,
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  RUNTIME_BRANDS,
  resolveLimit,
} from './authorization-model-support';
import { readCurrentPolicyGrants } from './page-access-grant';
import { readPolicyHeadsByPrincipals } from './page-access-policy';
import { objectIdHex, principalKeyOf } from './page-access-canonical';
import type { PagePermissionLevel } from './page-permission-level';
import { hasRoleMembersPrimary } from './user-authorization-state';

const MODULE = 'role';

/** Active Roles are capped so the admin list and the evaluator's per-request Role reads stay bounded. */
const MAX_ACTIVE_ROLES = 1024;
const ROLE_PAGE_LIMIT = 256;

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
  },
  { autoIndex: false, autoCreate: false },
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
): Promise<{ items: readonly RoleSnapshot[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: ROLE_PAGE_LIMIT, max: ROLE_PAGE_LIMIT });
  return guarded(MODULE, async () => {
    const idFilter: Record<string, unknown> = {};
    if (input.ids) idFilter.$in = [...input.ids];
    if (input.after) idFilter.$gt = input.after;
    const filter: Record<string, unknown> = { status: 'active' };
    if (Object.keys(idFilter).length > 0) filter._id = idFilter;
    const rows = await compileRole(crowi)
      .find(filter)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<RoleRow[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1]._id : null;
    return Object.freeze({ items: Object.freeze(page.map(toSnapshot)), next });
  });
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
        { $set: { displayName: input.displayName, normalizedName: normalized } },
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
 */
export async function deactivateRole(
  crowi: Crowi,
  input: { permit: RoleDeactivationPermit },
): Promise<{ kind: 'deactivated' | 'already-inactive' | 'protected' | 'missing' }> {
  assertRuntimeBrand(MODULE, input?.permit, RUNTIME_BRANDS.roleDeactivationPermit, 'deactivation permit');
  const roleId = input.permit.roleId;
  return guarded(MODULE, async () => {
    const Role = compileRole(crowi);
    const result = await Role.updateOne(
      { _id: roleId, protected: false, status: 'active' },
      { $set: { status: 'inactive', normalizedName: tombstoneName(roleId) } },
    );
    if (result.matchedCount === 1) return { kind: 'deactivated' as const };
    const row = await Role.findById(roleId).read('primary').lean<RoleRow | null>().exec();
    if (!row) return { kind: 'missing' as const };
    if (row.protected) return { kind: 'protected' as const };
    return { kind: 'already-inactive' as const };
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
 * Boot-only, fixed-effect creation of the protected `everyone` Role. It takes no name,
 * metadata or status: the only effect a caller can select is convergence on the
 * canonical row. It never repairs a malformed row — it stops boot with a sanitized
 * health error — and every caller returns the `_id` from the primary re-read rather than
 * from a local candidate, so racing boots agree on one identity.
 */
export async function ensureEveryoneRoleAtBoot(crowi: Crowi): Promise<EnsureEveryoneRoleResult> {
  return guarded(MODULE, async () => {
    const collection = compileRole(crowi).collection;
    // Looking up by name alone would treat a row whose name was damaged as absent and mint a second protected
    // `everyone`; any row that carries an `everyone`-only marker is a candidate, and it must be exactly one.
    const readRow = async (): Promise<EveryoneHealthRow | null> => {
      const candidates = (await collection
        .find({ $or: [{ normalizedName: 'everyone' }, { protected: true }, { membership: 'implicit-all' }] }, { readPreference: 'primary' })
        .limit(2)
        .toArray()) as EveryoneHealthRow[];
      if (candidates.length > 1) throw new RoleHealthError('everyone-identity');
      return candidates[0] ?? null;
    };

    const first = await readRow();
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

    const row = await readRow();
    assertEveryoneHealthy(row);
    return { kind, roleId: row._id };
  });
}

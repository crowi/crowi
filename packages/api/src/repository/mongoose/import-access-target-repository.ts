/**
 * The read-only Mongoose side of the data import's view of the target wiki's authorization. Every read goes to the
 * primary, authorization collections are read through their owner modules, and nothing here writes, creates a
 * collection or builds an index. No query is issued per user or per Page.
 */
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isObjectId } from 'src/models/authorization-model-support';
import { canonicalizeBindings, FOLLOWS_DEFAULT_KEY, isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { DECISION_PAGE_FIELDS, hasPersistedReferenceShape, isReadEvidenceValid, normalizeDecisionPageEvidence } from 'src/models/page-read-evidence';
import { readAllActiveRoles } from 'src/models/role';
import { readUserAuthorizationStatesByIds, scanUserAuthorizationStates, type UserAuthorizationSnapshot } from 'src/models/user-authorization-state';
import type { ExistingAccessPage, ImportAccessTargetReader } from 'src/repository/import-access-target-repository';
import type { AccessActorFact, AccessPolicyFact, AccessRoleFact } from 'src/service/import/access-types';
import { ImportPlanError } from 'src/service/import/plan-file';
import type { TargetId } from 'src/service/import/plan-types';
import { followsDefaultOwnerOf } from 'src/service/page-access/default-overlay';

const ACTOR_BATCH = 100;
const STATE_BATCH = 100;
const PAGE_BATCH = 200;
const PAGE_PROJECTION = Object.fromEntries(DECISION_PAGE_FIELDS.split(' ').map((field) => [field, 1]));

type Field = 'users' | 'states' | 'roles' | 'policy' | 'pages';
type Row = Record<string, unknown>;

const broken = (field: Field) => new ImportPlanError('target-not-ready', 'read-failure', { field });

/** The hex strings of a set of ids in byte order, each once. */
const sortedHex = (ids: readonly Types.ObjectId[]): TargetId[] => [...new Set(ids.map(objectIdHex))].sort();

/** The sets of a state snapshot, refused when the stored row holds anything else. */
function actorState(state: UserAuthorizationSnapshot) {
  const { generation, roleIds, claims } = state;
  const claimIds = claims.map((claim) => claim.pageId);
  if (!Number.isSafeInteger(generation) || generation < 0 || !roleIds.every(isObjectId) || !claimIds.every(isObjectId)) throw broken('states');
  return { generation, roleIds, claimIds };
}

export function createImportAccessTargetReader(crowi: Crowi, options: Readonly<{ signal?: AbortSignal }> = {}): ImportAccessTargetReader {
  const { signal } = options;

  /** What a failed read throws: the abort reason once aborted, else an error that says only which collection failed. */
  const failure = (field: Field, err: unknown): unknown => {
    signal?.throwIfAborted();
    return err instanceof ImportPlanError ? err : broken(field);
  };

  async function reading<T>(field: Field, run: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (err) {
      throw failure(field, err);
    }
  }

  const idArgument = (field: Field, value: TargetId): Types.ObjectId => {
    if (!isLowercaseObjectIdHex(value)) throw broken(field);
    return new Types.ObjectId(value);
  };

  const activeRoles = (): Promise<AccessRoleFact[]> =>
    reading('roles', async () => {
      const roles = await readAllActiveRoles(crowi);
      const implicit = roles.filter((role) => role.membership === 'implicit-all');
      if (implicit.length !== 1 || implicit[0].normalizedName !== 'everyone' || implicit[0].protected !== true) throw broken('roles');
      return roles.map((role) => {
        const { _id, displayName, membership, stateRevision } = role;
        if (
          !isObjectId(_id) ||
          typeof displayName !== 'string' ||
          (membership !== 'explicit' && membership !== 'implicit-all') ||
          typeof role.protected !== 'boolean' ||
          (stateRevision !== null && !isObjectId(stateRevision))
        ) {
          throw broken('roles');
        }
        return Object.freeze({
          roleId: objectIdHex(_id),
          name: displayName,
          stateRevision: stateRevision && objectIdHex(stateRevision),
          membership,
          protected: role.protected,
        });
      });
    });

  async function* readAccessActors(): AsyncIterable<AccessActorFact> {
    const explicit = new Set((await activeRoles()).filter((role) => role.membership === 'explicit').map((role) => role.roleId));
    const User = crowi.model('User');
    const statuses: unknown[] = [User.STATUS_REGISTERED, User.STATUS_ACTIVE, User.STATUS_SUSPENDED, User.STATUS_INVITED];

    let after: Types.ObjectId | undefined;
    do {
      const { users, next } = await reading('users', async () => {
        // One row past the batch says whether another batch follows, so an exact multiple costs no extra query.
        const rows = (await User.collection
          .find(
            { status: { $ne: User.STATUS_DELETED }, ...(after ? { _id: { $gt: after } } : {}) },
            { projection: { name: 1, status: 1 }, readPreference: 'primary' },
          )
          .sort({ _id: 1 })
          .limit(ACTOR_BATCH + 1)
          .toArray()) as unknown as Row[];
        const users = rows.slice(0, ACTOR_BATCH).map(({ _id, name: stored, status }) => {
          // An invitation is saved without a name; the invitee chooses one when accepting.
          const name = status === User.STATUS_INVITED ? (stored ?? '') : stored;
          if (!isObjectId(_id) || typeof name !== 'string' || !statuses.includes(status)) throw broken('users');
          return { _id, name, status: status as number };
        });
        return { users, next: rows.length > ACTOR_BATCH ? users[users.length - 1]._id : undefined };
      });
      if (users.length === 0) return;

      const actors = await reading('states', async () => {
        const states = await readUserAuthorizationStatesByIds(
          crowi,
          users.map((user) => user._id),
        );
        return states.map((state, i): AccessActorFact => {
          const { generation, roleIds, claimIds } = actorState(state);
          return Object.freeze({
            userId: objectIdHex(users[i]._id),
            name: users[i].name,
            status: users[i].status,
            generation,
            roleIds: Object.freeze(sortedHex(roleIds).filter((id) => explicit.has(id))),
            claimPageIds: Object.freeze(sortedHex(claimIds)),
          });
        });
      });
      for (const actor of actors) {
        signal?.throwIfAborted();
        yield actor;
      }
      after = next;
    } while (after);
  }

  async function* readAccessRoles(): AsyncIterable<AccessRoleFact> {
    for (const role of await activeRoles()) {
      signal?.throwIfAborted();
      yield role;
    }
  }

  async function* scanRoleWitnessStateUserIds(roleId: TargetId): AsyncIterable<TargetId> {
    const role = idArgument('states', roleId);
    let after: Types.ObjectId | null = null;
    do {
      const { userIds, next } = await reading('states', async () => {
        const page = await scanUserAuthorizationStates(crowi, { after, limit: STATE_BATCH });
        const userIds: TargetId[] = [];
        for (const { snapshot } of page.items) {
          const { roleIds } = actorState(snapshot);
          // A row under anything but an ObjectId would also derail the cursor, whose comparison is per BSON type.
          if (!isObjectId(snapshot.userId)) throw broken('states');
          if (roleIds.some((id) => id.equals(role))) userIds.push(objectIdHex(snapshot.userId));
        }
        return { userIds, next: page.next };
      });
      for (const userId of userIds) {
        signal?.throwIfAborted();
        yield userId;
      }
      after = next;
    } while (after);
  }

  async function readAccessPolicy(policyId: TargetId): Promise<AccessPolicyFact> {
    const id = idArgument('policy', policyId);
    const head = await reading('policy', () => readCurrentPolicy(crowi, id));
    if (!head || !isLowercaseObjectIdHex(head.headRevision) || !Number.isSafeInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) {
      throw broken('policy');
    }
    const bindings = await reading('policy', () => readCurrentPolicyGrants(crowi, head));
    return Object.freeze({
      policyId: objectIdHex(head._id),
      headRevision: head.headRevision,
      authorizationEpoch: head.authorizationEpoch,
      anchorPageId: head.anchorPageId && objectIdHex(head.anchorPageId),
      digest: canonicalizeBindings(bindings).digest,
      bindings,
    });
  }

  /** The Page as evidence, or `null` for a redirect stub or a Page mid-move. Every row is verified first. */
  function scopePage(row: Row): ExistingAccessPage | null {
    const evidence = hasPersistedReferenceShape(row) ? normalizeDecisionPageEvidence(row) : null;
    const { path } = row;
    if (!evidence || !isReadEvidenceValid(evidence) || typeof path !== 'string' || path === '') throw broken('pages');
    if (evidence.redirectTo !== null || evidence.accessPolicyTransition !== null) return null;
    // A rename that left its status behind is not a settled Page, and the fact has no way to say so.
    if (evidence.status === 'renaming') throw broken('pages');
    return Object.freeze({
      pageId: objectIdHex(evidence.pageId),
      path,
      status: evidence.status,
      creatorId: evidence.creator && objectIdHex(evidence.creator),
    });
  }

  /** The policies that follow the default, each with its owner. */
  async function readFollowingPolicies(): Promise<Map<TargetId, TargetId>> {
    const owners = new Map<TargetId, TargetId>();
    let after: Types.ObjectId | undefined;
    do {
      const batch = await reading('policy', () => readPolicyHeadsByPrincipals(crowi, { principalKeys: [FOLLOWS_DEFAULT_KEY], after }));
      for (const head of batch.items) {
        const owner = followsDefaultOwnerOf(head);
        if (!owner) throw broken('policy');
        owners.set(objectIdHex(head._id), owner);
      }
      after = batch.next ?? undefined;
    } while (after);
    return owners;
  }

  async function* scanAccessScopePages(policyId: TargetId): AsyncIterable<ExistingAccessPage> {
    const id = idArgument('pages', policyId);
    const head = await reading('policy', () => readCurrentPolicy(crowi, id));
    const owners = head?.scopeKey === 'root' ? await readFollowingPolicies() : new Map<TargetId, TargetId>();
    const policyIds = [id, ...[...owners.keys()].map((hex) => new Types.ObjectId(hex))];
    signal?.throwIfAborted();
    try {
      const cursor = crowi
        .model('Page')
        .collection.find({ effectiveAccessPolicyId: { $in: policyIds } }, { projection: PAGE_PROJECTION, batchSize: PAGE_BATCH, readPreference: 'primary' });
      try {
        for await (const row of cursor as unknown as AsyncIterable<Row>) {
          signal?.throwIfAborted();
          const page = scopePage(row);
          const homeOwnerId = owners.get(objectIdHex(row.effectiveAccessPolicyId as Types.ObjectId));
          if (page) yield homeOwnerId ? { ...page, homeOwnerId } : page;
        }
      } finally {
        await cursor.close();
      }
    } catch (err) {
      throw failure('pages', err);
    }
  }

  return { readAccessActors, readAccessRoles, scanRoleWitnessStateUserIds, readAccessPolicy, scanAccessScopePages };
}

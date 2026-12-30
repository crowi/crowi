/**
 * Which accounts, Roles and memberships an import uses or creates. Only an explicit mapping uses something that already
 * exists; names that clash are renamed as whole groups, so the result does not depend on the order of the records.
 */
import { UsernameSchema, UserPublicStatus } from '@crowi/api-contract';
import {
  type BundleRef,
  type BundleSource,
  canonicalJson,
  type DateString,
  type Digest,
  type PersonRecord,
  sha256Hex,
  sourceRefDigest,
} from '@crowi/import-contract';
import { MAX_ACTIVE_ROLES } from 'src/models/role';
import { MAX_ROLES_PER_USER } from 'src/models/user-authorization-state';
import type { ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { MAX_BINDINGS_PER_POLICY } from 'src/service/page-access/policy-bindings';
import { importPlaceholderEmail } from 'src/util/reserved-account-email';
import { plannedRoleIdentity, type RoleIdentity } from './people-roles';
import {
  compareUtf8,
  groupBy,
  type ImportIdSource,
  importIdempotencyKey,
  importIssue,
  importRecordDigest,
  importTextDigest,
  sortByRef,
} from './plan-allocation';
import {
  type Contribution,
  decodeRoleOrder,
  encodeRoleOrder,
  IMPORT_PLAN_LIMITS,
  type IssueSubject,
  type MembershipPlanEntry,
  type MembershipUseReport,
  type MissingAuthor,
  type PersonPlanEntry,
  type PlanIssue,
  type PlannedRoleIdentity,
  type PlanRef,
  type RolePlanEntry,
  type TargetId,
} from './plan-types';

export const MISSING_AUTHOR_HELPER_REF = 'helper/person/missing-author';
const HELPER_PERSON_NAME = 'Unknown source author';

const ACTIVE_STATUSES: readonly number[] = [UserPublicStatus.ACTIVE, UserPublicStatus.SUSPENDED];

/** The identity of the run that the digests of helper records are derived from. */
export type ImportOrigin = Readonly<{ source: BundleSource; sourceIdentityDigest: Digest; migrationIdentity: Digest }>;

const jcs = (value: readonly string[]): Buffer => canonicalJson([...value], IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes);
const fold = (value: string): string => value.toLowerCase();

function refDigest(origin: ImportOrigin, kind: 'person' | 'role', ref: PlanRef): Digest {
  if (!ref.startsWith('helper/')) return importRecordDigest(origin.source, ref as BundleRef);
  return sourceRefDigest({
    sourceInstance: `crowi.import.helper.v1:${origin.sourceIdentityDigest}`,
    datasetIdentity: origin.migrationIdentity,
    entityKind: kind,
    sourceId: ref,
  });
}

/** The person a record names, or the one the decision about missing authors picked; null while it is undecided. */
export function resolveImportAuthor(author: BundleRef<'person'> | null, decision: MissingAuthor | undefined): PlanRef | null {
  if (author !== null) return author;
  if (decision === undefined) return null;
  return decision === 'missing-person' ? MISSING_AUTHOR_HELPER_REF : decision;
}

export function toPlannedRoleIdentity(role: RoleIdentity): PlannedRoleIdentity {
  return {
    roleId: role.roleId,
    stateRevision: role.stateRevision,
    displayName: role.displayName,
    normalizedName: role.normalizedName,
    description: role.description,
    color: role.color,
    order: encodeRoleOrder(role.order),
    membership: role.membership,
    protected: role.protected,
  };
}

const conflictMap = (conflicts: readonly { value: string; userIds: TargetId[] }[]): Map<string, TargetId[]> => {
  const map = new Map<string, TargetId[]>();
  for (const { value, userIds } of conflicts) map.set(fold(value), [...(map.get(fold(value)) ?? []), ...userIds]);
  return map;
};

const sortedUnique = <T extends string>(values: Iterable<T>): T[] => [...new Set(values)].sort(compareUtf8);

const issuesInRefOrder = (issues: PlanIssue[]): PlanIssue[] => issues.sort((a, b) => compareUtf8(a.refs[0] ?? '', b.refs[0] ?? ''));

const subject = (kind: 'person' | 'role', ref: PlanRef, name: string | null): IssueSubject => ({ kind, ref, path: null, title: null, name });

// ---------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------

type PersonInput = Pick<PersonRecord, 'ref' | 'displayName' | 'email' | 'username'>;

type NewPerson = {
  ref: PlanRef;
  record: PersonInput | null;
  userId: TargetId;
  digest: Digest;
  syntheticEmail: string;
  candidate: string | null;
  fallback: string;
  usesFallback: boolean;
  reason: 'retained' | 'invalid' | 'collision' | 'missing' | 'fallback';
};

const displayNameUsable = (name: string): boolean => {
  const size = Buffer.byteLength(name, 'utf8');
  return size >= 1 && size <= 256 && !/[\p{Cc}\p{Cf}@]/u.test(name);
};

/** An unusable display name stays out of the report, which would otherwise repeat an address typed as a name. */
const personSubject = (ref: PlanRef, name: string): IssueSubject => subject('person', ref, displayNameUsable(name) ? name : null);

export async function planImportPeople(
  input: ImportOrigin &
    Readonly<{
      people: readonly PersonInput[];
      mappings: readonly Readonly<{ person: BundleRef<'person'>; userId: TargetId }>[];
      missingAuthorHelper: boolean;
    }>,
  reader: Pick<ImportPlanTargetReader, 'readPeople'>,
  ids: ImportIdSource,
): Promise<Contribution<readonly PersonPlanEntry[]>> {
  const mapped = new Map(input.mappings.map((entry) => [entry.person, entry.userId]));
  const records = sortByRef(input.people);
  const newPeople: NewPerson[] = [];
  const addNew = (ref: PlanRef, record: PersonInput | null) => {
    const userId = sha256Hex(jcs(['crowi.import.person-id.v1', input.migrationIdentity, ref])).slice(0, 24);
    const valid = record?.username !== undefined && UsernameSchema.safeParse(record.username).success;
    const reason = record === null ? 'fallback' : record.username === undefined ? 'missing' : valid ? 'retained' : 'invalid';
    newPeople.push({
      ref,
      record,
      userId,
      digest: refDigest(input, 'person', ref),
      syntheticEmail: importPlaceholderEmail(userId),
      candidate: valid ? (record.username as string) : null,
      fallback: `import-${userId}`,
      usesFallback: !valid,
      reason,
    });
  };
  for (const record of records) if (!mapped.has(record.ref)) addNew(record.ref, record);
  if (input.missingAuthorHelper) addNew(MISSING_AUTHOR_HELPER_REF, null);

  const mappedRecords = records.filter((record) => mapped.has(record.ref));
  const facts = await reader.readPeople(
    sortedUnique(mappedRecords.map((record) => mapped.get(record.ref) as TargetId)),
    [...new Set(newPeople.flatMap((person) => (person.candidate === null ? [person.fallback] : [person.candidate, person.fallback])))],
    [...new Set(newPeople.flatMap((person) => (person.record?.email === undefined ? [person.syntheticEmail] : [person.syntheticEmail, person.record.email])))],
  );
  const usernameConflicts = conflictMap(facts.usernameConflicts);
  const emailConflicts = conflictMap(facts.emailConflicts);

  const byCandidate = groupBy(
    newPeople.filter((person) => person.candidate !== null),
    (person) => fold(person.candidate as string),
  );
  const fallBack = (person: NewPerson) => {
    person.usesFallback = true;
    person.reason = 'collision';
  };
  for (const [key, group] of byCandidate) {
    if (group.length > 1 || usernameConflicts.has(key)) group.forEach(fallBack);
  }
  const queue = newPeople.filter((person) => person.usesFallback);
  for (let head = 0; head < queue.length; head++) {
    for (const clash of byCandidate.get(fold(queue[head].fallback)) ?? []) {
      if (clash.usesFallback) continue;
      fallBack(clash);
      queue.push(clash);
    }
  }

  const issues: PlanIssue[] = [];
  const names = new Set<string>();
  for (const person of newPeople) {
    const username = fold(person.usesFallback ? person.fallback : (person.candidate as string));
    const holders = [...(person.usesFallback ? (usernameConflicts.get(username) ?? []) : []), ...(emailConflicts.get(fold(person.syntheticEmail)) ?? [])];
    if (holders.length > 0 || names.has(username)) {
      const subjects = [personSubject(person.ref, person.record?.displayName ?? HELPER_PERSON_NAME)];
      issues.push(importIssue('identity-taken', { refs: [person.ref], targetIds: sortedUnique(holders), subjects }));
    }
    names.add(username);
  }

  const existing = new Map(facts.people.map((person) => [person.userId, person]));
  const ineligible = new Set(facts.ineligibleIds);
  const entries: PersonPlanEntry[] = [];
  for (const record of mappedRecords) {
    const userId = mapped.get(record.ref) as TargetId;
    const person = existing.get(userId);
    if (!person || ineligible.has(userId) || !ACTIVE_STATUSES.includes(person.status)) {
      const subjects = [personSubject(record.ref, record.displayName)];
      issues.push(importIssue('mapped-person-unusable', { refs: [record.ref], targetIds: [userId], subjects }));
      continue;
    }
    entries.push({
      ref: record.ref,
      claimCollisionUserIds: [],
      originalUsernameDigest: record.username === undefined ? null : importTextDigest(record.username),
      step: {
        kind: 'person.map',
        expected: {
          userId: person.userId,
          username: person.username,
          name: person.name,
          emailDigest: importTextDigest(person.email),
          status: person.status,
          admin: person.admin,
        },
      },
      syntheticEmail: null,
      reason: 'mapped',
    });
  }
  if (issues.length > 0) return { kind: 'issues', issues: issuesInRefOrder(issues), complete: true };

  for (const person of sortByRef(newPeople)) {
    const { record } = person;
    const email = record?.email;
    const username = record?.username;
    entries.push({
      ref: person.ref,
      claimCollisionUserIds: email === undefined ? [] : sortedUnique(emailConflicts.get(fold(email)) ?? []),
      originalUsernameDigest: username === undefined ? null : importTextDigest(username),
      step: {
        kind: 'person.create',
        userId: person.userId,
        sourceRefDigest: person.digest,
        username: person.usesFallback ? person.fallback : (person.candidate as string),
        name:
          record === null ? HELPER_PERSON_NAME : displayNameUsable(record.displayName) ? record.displayName : `Imported person ${person.digest.slice(0, 8)}`,
        auditOperationId: ids.objectId(),
      },
      syntheticEmail: person.syntheticEmail,
      reason: person.reason,
    });
  }
  return { kind: 'complete', value: sortByRef(entries) };
}

// ---------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------

type RoleCandidate = { displayName: string; normalizedName: string; reserved: boolean; validPresentation: boolean };

const rolePrefixUsable = (prefix: string): boolean =>
  prefix !== '' && prefix === prefix.trim() && !/[\p{Cc}\p{Cf}]/u.test(prefix) && Buffer.byteLength(prefix, 'utf8') <= 128;

export async function planImportRoles(
  input: ImportOrigin &
    Readonly<{
      roles: readonly Readonly<{ ref: PlanRef; name: string }>[];
      mappings: readonly Readonly<{ role: BundleRef<'role'>; roleId: TargetId }>[];
      rolePrefix: string;
      runId: TargetId;
    }>,
  reader: Pick<ImportPlanTargetReader, 'readRoles' | 'normalizeRoleCandidate'>,
  ids: ImportIdSource,
): Promise<Contribution<readonly RolePlanEntry[]>> {
  if (!rolePrefixUsable(input.rolePrefix)) {
    return { kind: 'issues', issues: [importIssue('role-name-invalid', { field: 'rolePrefix' })], complete: false };
  }
  const mapped = new Map<PlanRef, TargetId>(input.mappings.map((entry) => [entry.role, entry.roleId]));
  const sources = sortByRef(input.roles);
  const candidateOf = (displayName: string): RoleCandidate => ({ displayName, ...reader.normalizeRoleCandidate(displayName) });
  const created = sources
    .filter((role) => !mapped.has(role.ref))
    .map((role) => {
      const displayName = `${input.rolePrefix} ${role.name}`;
      return {
        role,
        plain: candidateOf(displayName),
        suffixed: candidateOf(`${displayName} #${refDigest(input, 'role', role.ref).slice(0, 8)}`),
        usesSuffix: false,
      };
    });

  const issues: PlanIssue[] = [];
  const invalid = ({ ref, name }: (typeof sources)[number]) =>
    issues.push(importIssue('role-name-invalid', { refs: [ref], subjects: [subject('role', ref, name)] }));
  for (const entry of created) if (!entry.plain.validPresentation) invalid(entry.role);

  const facts = await reader.readRoles(sortedUnique(sources.flatMap((role) => mapped.get(role.ref) ?? [])), [
    ...new Set(created.flatMap((entry) => [entry.plain.normalizedName, entry.suffixed.normalizedName])),
  ]);
  const occupied = new Set(facts.occupiedNormalizedNames);

  const byName = groupBy(created, (entry) => entry.plain.normalizedName);
  for (const [name, group] of byName) {
    if (group.length > 1 || occupied.has(name) || group.some((entry) => entry.plain.reserved)) {
      for (const entry of group) entry.usesSuffix = true;
    }
  }
  const queue = created.filter((entry) => entry.usesSuffix);
  for (let head = 0; head < queue.length; head++) {
    for (const clash of byName.get(queue[head].suffixed.normalizedName) ?? []) {
      if (clash.usesSuffix) continue;
      clash.usesSuffix = true;
      queue.push(clash);
    }
  }

  const finalNames = new Map<string, number>();
  for (const entry of created) {
    const { normalizedName } = entry.usesSuffix ? entry.suffixed : entry.plain;
    finalNames.set(normalizedName, (finalNames.get(normalizedName) ?? 0) + 1);
  }
  for (const entry of queue) {
    if (!entry.plain.validPresentation) continue;
    const { normalizedName, reserved, validPresentation } = entry.suffixed;
    if (occupied.has(normalizedName) || reserved || !validPresentation || (finalNames.get(normalizedName) as number) > 1) invalid(entry.role);
  }

  const existing = new Map(facts.roles.map((role) => [role.roleId, role]));
  const invalidIds = new Set(facts.invalidRoleIds);
  for (const role of sources) {
    const roleId = mapped.get(role.ref);
    if (roleId !== undefined && (!existing.has(roleId) || invalidIds.has(roleId))) {
      const subjects = [subject('role', role.ref, role.name)];
      issues.push(importIssue('mapped-role-unusable', { refs: [role.ref], targetIds: [roleId], subjects }));
    }
  }
  const active = facts.activeCount + created.length;
  if (active > MAX_ACTIVE_ROLES) {
    const refs = created.map((entry) => entry.role.ref);
    const subjects = created.map(({ role }) => subject('role', role.ref, role.name));
    issues.push(importIssue('role-limit', { refs, subjects, observed: active, limit: MAX_ACTIVE_ROLES }));
  }
  if (issues.length > 0) return { kind: 'issues', issues: issuesInRefOrder(issues), complete: true };

  const createdByRef = new Map(created.map((entry) => [entry.role.ref, entry]));
  const entries = sources.map((role): RolePlanEntry => {
    const originalNameDigest = importTextDigest(role.name);
    const entry = createdByRef.get(role.ref);
    if (!entry) {
      const expected = toPlannedRoleIdentity(existing.get(mapped.get(role.ref) as TargetId) as RoleIdentity);
      return { ref: role.ref, step: { kind: 'role.map', expected }, reason: 'mapped', originalNameDigest };
    }
    const { displayName, normalizedName } = entry.usesSuffix ? entry.suffixed : entry.plain;
    const roleId = ids.objectId();
    return {
      ref: role.ref,
      step: {
        kind: 'role.create',
        roleId,
        stateRevision: ids.objectId(),
        displayName,
        normalizedName,
        description: '',
        color: null,
        order: encodeRoleOrder(0),
        operationId: ids.objectId(),
        idempotencyKey: importIdempotencyKey(input.runId, 'role', roleId),
      },
      reason: entry.usesSuffix ? 'collision' : 'retained',
      originalNameDigest,
    };
  });
  return { kind: 'complete', value: entries };
}

// ---------------------------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------------------------

type PlannedUser = { userId: TargetId; ref: PlanRef; name: string; username: string; created: boolean; suspended: boolean };
type PlannedRoleRow = { roleId: TargetId; ref: PlanRef; mapped: boolean; identity: PlannedRoleIdentity };
type Pair = {
  user: PlannedUser;
  role: PlannedRoleRow;
  refs: Set<BundleRef<'roleMembership'>>;
  personRefs: Set<PlanRef>;
  roleRefs: Set<PlanRef>;
};
type ActorState = { generation: number; roleIds: readonly TargetId[]; createdAt: DateString | null };
type Use = { policyId: TargetId; headRevision: string; anchorPageId: TargetId | null; level: 'read' | 'comment' | 'edit' | 'manage'; path: string };

function plannedUsers(people: readonly PersonPlanEntry[]) {
  const byRef = new Map<PlanRef, PlannedUser>();
  const byId = new Map<TargetId, PlannedUser>();
  for (const entry of sortByRef(people)) {
    const { step } = entry;
    const userId = step.kind === 'person.create' ? step.userId : step.expected.userId;
    let user = byId.get(userId);
    if (!user) {
      user = {
        userId,
        ref: entry.ref,
        name: step.kind === 'person.create' ? step.name : step.expected.name,
        username: step.kind === 'person.create' ? step.username : step.expected.username,
        created: step.kind === 'person.create',
        suspended: step.kind === 'person.create' || step.expected.status === UserPublicStatus.SUSPENDED,
      };
      byId.set(userId, user);
    }
    byRef.set(entry.ref, user);
  }
  return byRef;
}

function plannedRoles(roles: readonly RolePlanEntry[], runId: TargetId) {
  const byRef = new Map<PlanRef, PlannedRoleRow>();
  const byId = new Map<TargetId, PlannedRoleRow>();
  for (const { ref, step } of sortByRef(roles)) {
    const identity =
      step.kind === 'role.map' ? step.expected : toPlannedRoleIdentity(plannedRoleIdentity({ ...step, index: 0, runId, order: decodeRoleOrder(step.order) }));
    let role = byId.get(identity.roleId);
    if (!role) {
      role = { roleId: identity.roleId, ref, mapped: step.kind === 'role.map', identity };
      byId.set(identity.roleId, role);
    }
    byRef.set(ref, role);
  }
  return byRef;
}

type MembershipInput = Readonly<{ ref: BundleRef<'roleMembership'> | null; person: PlanRef; role: PlanRef }>;

/** One pair for each account and Role, whatever number of records name it, in the order of their first references. */
function pairMemberships(
  memberships: readonly MembershipInput[],
  users: ReadonlyMap<PlanRef, PlannedUser>,
  roles: ReadonlyMap<PlanRef, PlannedRoleRow>,
): Pair[] {
  const pairs = new Map<string, Pair>();
  for (const membership of memberships) {
    const user = users.get(membership.person);
    const role = roles.get(membership.role);
    if (!user || !role) throw new Error('import membership of an unplanned person or role');
    const key = `${user.userId}:${role.roleId}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = { user, role, refs: new Set(), personRefs: new Set(), roleRefs: new Set() };
      pairs.set(key, pair);
    }
    if (membership.ref !== null) pair.refs.add(membership.ref);
    pair.personRefs.add(membership.person);
    pair.roleRefs.add(membership.role);
  }
  return [...pairs.values()].sort((a, b) => compareUtf8(a.user.ref, b.user.ref) || compareUtf8(a.role.ref, b.role.ref));
}

/** The references a membership entry holds. */
function membershipRefs({ user, role, ...pair }: Pair) {
  const refs = sortedUnique(pair.refs);
  return {
    ref: (refs[0] ?? `helper/membership/${sha256Hex(jcs([user.ref, role.ref]))}`) as PlanRef,
    refs,
    personRefs: sortedUnique(pair.personRefs),
    roleRefs: sortedUnique(pair.roleRefs),
  };
}

/** The account, Role and references of every membership entry these inputs give, without reading the target. */
export function importMembershipRefs(
  input: Readonly<{
    memberships: readonly MembershipInput[];
    people: readonly PersonPlanEntry[];
    roles: readonly RolePlanEntry[];
    runId: TargetId;
  }>,
) {
  return pairMemberships(input.memberships, plannedUsers(input.people), plannedRoles(input.roles, input.runId)).map((pair) => ({
    userId: pair.user.userId,
    roleId: pair.role.roleId,
    ...membershipRefs(pair),
  }));
}

export async function planImportMemberships(
  input: Readonly<{
    memberships: readonly MembershipInput[];
    people: readonly PersonPlanEntry[];
    roles: readonly RolePlanEntry[];
    explicitPolicies: readonly Readonly<{ policyId: TargetId; bindingCount: number }>[];
    runId: TargetId;
    executionAt: DateString;
  }>,
  reader: Pick<ImportPlanTargetReader, 'readActorRoles' | 'readMappedRoleUses'>,
  ids: ImportIdSource,
): Promise<Contribution<Readonly<{ memberships: readonly MembershipPlanEntry[]; uses: readonly MembershipUseReport[] }>>> {
  const ordered = pairMemberships(input.memberships, plannedUsers(input.people), plannedRoles(input.roles, input.runId));

  const byUser = groupBy(ordered, (pair) => pair.user);
  const membershipSubjects = (user: PlannedUser, held: readonly Pair[]): IssueSubject[] => [
    personSubject(user.ref, user.name),
    ...held.map(({ role }) => subject('role', role.ref, role.identity.displayName)),
  ];

  const issues: PlanIssue[] = [];
  const uses = new Map<TargetId, Use[]>();
  const readUses = async (roleId: TargetId): Promise<Use[]> => {
    let known = uses.get(roleId);
    if (!known) {
      known = [];
      for await (const use of reader.readMappedRoleUses(roleId)) known.push(use);
      uses.set(roleId, known);
    }
    return known;
  };

  const memberships: MembershipPlanEntry[] = [];
  const reports: MembershipUseReport[] = [];
  for (const [user, group] of byUser) {
    let before: ActorState = { generation: 0, roleIds: [], createdAt: null };
    const relations = new Map<TargetId, MembershipPlanEntry['step']['relationBefore']>();
    if (!user.created) {
      const read = await reader.readActorRoles(user.userId, group.map((pair) => pair.role.roleId).sort(compareUtf8));
      before = { ...read.actor, roleIds: sortedUnique(read.actor.roleIds) };
      for (const relation of read.relations) relations.set(relation.roleId, relation.value);
      const held = new Set(before.roleIds);
      const torn = group.filter((pair) => held.has(pair.role.roleId) !== (pair.role.mapped && relations.get(pair.role.roleId)?.present === true));
      if (torn.length > 0) {
        issues.push(
          importIssue('mapped-person-unusable', {
            refs: [user.ref],
            targetIds: [user.userId],
            field: 'memberships',
            subjects: membershipSubjects(user, torn),
          }),
        );
        continue;
      }
    }
    const held = new Set(before.roleIds);
    for (const pair of group) {
      const { role } = pair;
      const already = held.has(role.roleId);
      let after = before;
      if (!already) {
        held.add(role.roleId);
        after = { generation: before.generation + 1, roleIds: sortedUnique(held), createdAt: before.createdAt ?? input.executionAt };
      }
      const roleUses = role.mapped ? await readUses(role.roleId) : [];
      const operationId = ids.objectId();
      memberships.push({
        ...membershipRefs(pair),
        step: {
          kind: 'membership.add',
          userId: user.userId,
          roleId: role.roleId,
          role: role.identity,
          mappedRole: role.mapped,
          before,
          after,
          relationBefore: role.mapped ? (relations.get(role.roleId) ?? null) : null,
          disposition: already ? 'already-member' : 'add',
          operationId,
          idempotencyKey: importIdempotencyKey(input.runId, 'membership', `${user.userId}:${role.roleId}`),
          existingPolicyUses: roleUses.map(({ policyId, headRevision, anchorPageId, level }) => ({ policyId, headRevision, anchorPageId, level })),
        },
        existingPolicyPaths: roleUses.map((use) => use.path),
      });
      if (role.mapped && !already) {
        reports.push({
          userId: user.userId,
          username: user.username,
          roleId: role.roleId,
          roleName: role.identity.displayName,
          suspended: user.suspended,
          uses: roleUses,
        });
      }
      before = after;
    }
    if (before.roleIds.length > MAX_ROLES_PER_USER) {
      const observed = before.roleIds.length;
      const subjects = membershipSubjects(user, group);
      issues.push(importIssue('role-limit', { refs: [user.ref], targetIds: [user.userId], subjects, observed, limit: MAX_ROLES_PER_USER }));
    }
  }
  for (const policy of [...input.explicitPolicies].sort((a, b) => compareUtf8(a.policyId, b.policyId))) {
    if (policy.bindingCount > MAX_BINDINGS_PER_POLICY) {
      issues.push(importIssue('role-limit', { targetIds: [policy.policyId], observed: policy.bindingCount, limit: MAX_BINDINGS_PER_POLICY }));
    }
  }
  if (issues.length > 0) return { kind: 'issues', issues: issuesInRefOrder(issues), complete: true };
  return { kind: 'complete', value: { memberships, uses: reports } };
}

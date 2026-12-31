/**
 * The parts of the access report that are not rows: who reads which pages, what an existing Role's members gain, the
 * existing scopes a planned membership opens, and why a page is still undecided.
 */
import type { BundleRef } from '@crowi/import-contract';
import { Types } from 'mongoose';
import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import { isHiddenByLifecycle } from 'src/models/page-list-read-filter';
import { compareLevel, maxLevel } from 'src/models/page-permission-level';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import type { PageAccessComputation } from './access-computation';
import type { AccessSubject, Level, PositiveLevel } from './access-types';
import type { AccessBudget, AccessWorld, PageSource } from './plan-access-input';
import type {
  AccessFacts,
  AccessLevelDifference,
  AccessReader,
  AccessSummary,
  ExistingAccessIncrease,
  ExistingAccessLevel,
  ExistingRoleAccess,
  ReportPage,
} from './plan-access-types';
import { compareUtf8, sortByRef } from './plan-allocation';
import type { ImportTargetDraft, PlanRef, TargetId } from './plan-types';

// ---------------------------------------------------------------------------------------------
// Existing scopes (P7)
// ---------------------------------------------------------------------------------------------

/** What each user's planned memberships add to the policies those Roles are already used in. */
export function existingIncreasesOf(
  memberships: ImportTargetDraft['memberships'],
  facts: AccessFacts,
  people: AccessWorld['people'],
  everyoneRoleId: TargetId,
  budget: AccessBudget,
): ExistingAccessIncrease[] {
  type Step = ImportTargetDraft['memberships'][number]['step'];
  const groups = new Map<string, { userId: TargetId; policyId: TargetId; first: Step; last: Step }>();
  for (const { step } of memberships) {
    if (!step.mappedRole || step.disposition !== 'add') continue;
    for (const { policyId } of step.existingPolicyUses) {
      const key = `${step.userId}\0${policyId}`;
      const found = groups.get(key);
      if (!found) groups.set(key, { userId: step.userId, policyId, first: step, last: step });
      else {
        if (step.before.generation < found.first.before.generation) found.first = step;
        if (step.after.generation > found.last.after.generation) found.last = step;
      }
    }
  }
  const actors = new Map(facts.actors.map((actor) => [actor.userId, actor]));
  const scopes = new Map(facts.existingScopes.map((scope) => [scope.policy.policyId, scope]));
  const out: ExistingAccessIncrease[] = [];
  for (const key of [...groups.keys()].sort(compareUtf8)) {
    const { userId, policyId, first, last } = groups.get(key) as NonNullable<ReturnType<typeof groups.get>>;
    // A user the plan creates is not among the facts of the target, and gains this access once activated.
    const person = people.get(userId);
    const scope = scopes.get(policyId);
    if (!person || !scope) continue;
    // Authorization state does not hold everyone, so it is added or an everyone binding would be lost.
    const beforeRoles = new Set([...first.before.roleIds, everyoneRoleId]);
    const afterRoles = new Set([...last.after.roleIds, everyoneRoleId]);
    const claimPageIds = new Set(actors.get(userId)?.claimPageIds);
    const evaluate = (roleIds: ReadonlySet<string>, pageId: string | null): Level =>
      evaluateBindingLevel({ userId, roleIds, claimPageIds }, scope.policy.bindings, pageId);
    const general = { before: evaluate(beforeRoles, null), after: evaluate(afterRoles, null) };
    const pages: ExistingAccessLevel[] = [];
    const claimExceptions: ExistingAccessLevel[] = [];
    for (const page of scope.pages) {
      // The owner manages their user page before and after, whatever the default says.
      if (page.homeOwnerId === userId) continue;
      const creator = page.creatorId === null ? null : new Types.ObjectId(page.creatorId);
      if (isHiddenByLifecycle({ status: page.status, creator }, new Types.ObjectId(userId), 'any')) continue;
      const before = evaluate(beforeRoles, page.pageId);
      const after = evaluate(afterRoles, page.pageId);
      const entry = { pageId: page.pageId, path: page.path, status: page.status, creatorId: page.creatorId, before, after };
      if (compareLevel(after, before) > 0) pages.push(entry);
      if (claimPageIds.has(page.pageId) && (before !== general.before || after !== general.after)) claimExceptions.push(entry);
    }
    if (pages.length === 0) continue;
    const increase: ExistingAccessIncrease = {
      userId,
      name: person.name,
      status: person.status as number,
      policyId,
      headRevision: scope.policy.headRevision,
      path: scope.anchorPath,
      before: general.before,
      after: general.after,
      pages,
      claimExceptions,
    };
    budget.hold(userId, increase.name, ...pages.map((page) => page.path));
    budget.contribute(increase);
    out.push(increase);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Who reads the pages
// ---------------------------------------------------------------------------------------------

/** What one proof keeps, shared by every page it holds for: nothing of a page's own computation. */
export type ProvenAccess = Readonly<{
  bindings: readonly CanonicalPageAccessBinding[];
  bindingDigest: string;
  levelString: string;
  everyone: Level;
  /** The levels per descriptor, in the computation's order. */
  levels: readonly Level[];
  synthetic: readonly Readonly<{ ref: PlanRef; level: PositiveLevel }>[];
}>;

export type ProvenPage = Readonly<{ page: ReportPage; access: ProvenAccess }>;

/** One entry for each set of pages that holds the same bindings and the same expected levels. */
export function accessGroups(
  proven: readonly ProvenPage[],
  world: AccessWorld,
  synthetic: ReadonlyMap<TargetId, readonly TargetId[]>,
  budget: AccessBudget,
): AccessSummary['groups'] {
  const byKey = new Map<string, ProvenPage[]>();
  for (const entry of proven) {
    const key = `${entry.access.bindingDigest}\0${entry.access.levelString}`;
    const found = byKey.get(key);
    if (found) found.push(entry);
    else byKey.set(key, [entry]);
  }
  const { roles } = world.universe;
  const sortedRoles = [...roles].sort((a, b) => compareUtf8(a.roleId, b.roleId));
  const actors = [...world.universe.actors].sort((a, b) => compareUtf8(a.userId, b.userId));
  const membersOfSynthetic = new Map<TargetId, TargetId[]>();
  for (const [roleId, userIds] of synthetic) {
    for (const userId of userIds) membersOfSynthetic.set(userId, [...(membersOfSynthetic.get(userId) ?? []), roleId]);
  }

  return [...byKey.values()].map((entries) => {
    const [{ access }] = entries;
    const { bindings, bindingDigest } = access;
    const grants = new Map(bindings.map((binding) => [`${binding.principalType}\0${binding.principalId}`, binding.level]));
    const everyoneId = world.universe.everyoneRoleId;
    const roleGrants = (roleIds: readonly TargetId[]): AccessReader['grants'][number][] => [
      ...(grants.has(`role\0${everyoneId}`) ? [{ kind: 'everyone' as const, id: everyoneId }] : []),
      ...roleIds
        .filter((roleId) => grants.has(`role\0${roleId}`))
        .map((roleId) => ({ kind: synthetic.has(roleId) ? ('synthetic-role' as const) : ('role' as const), id: roleId })),
    ];
    const readers: AccessReader[] = [];
    const add = (reader: AccessReader) => {
      budget.hold(reader.id, reader.name);
      readers.push(reader);
    };
    sortedRoles.forEach((role, i) => {
      const level = access.levels[1 + i];
      if (level === 'none') return;
      add({ id: role.roleId, kind: 'role', name: world.roles.get(role.roleId)?.name ?? '', level, status: null, grants: roleGrants([role.roleId]) });
    });
    for (const role of access.synthetic) {
      const found = [...synthetic.keys()].find((roleId) => world.roles.get(roleId)?.ref === role.ref);
      if (found === undefined) continue;
      add({
        id: found,
        kind: 'role',
        name: world.roles.get(found)?.name ?? '',
        level: maxLevel(access.everyone, role.level),
        status: null,
        grants: roleGrants([found]),
      });
    }
    const actorsAt = 1 + sortedRoles.length;
    actors.forEach((actor, offset) => {
      const level = access.levels[actorsAt + offset];
      const exact = grants.has(`user\0${actor.userId}`);
      if (level === 'none' && !exact) return;
      const info = world.people.get(actor.userId);
      add({
        id: actor.userId,
        kind: 'person',
        name: info?.name ?? '',
        level,
        status: info?.status ?? null,
        grants: [
          ...roleGrants([...actor.roleIds, ...(membersOfSynthetic.get(actor.userId) ?? [])]),
          ...(exact ? [{ kind: 'exact-user' as const, id: actor.userId }] : []),
        ],
      });
    });
    return {
      policyBindingDigest: bindingDigest,
      pages: sortByRef(entries.map((entry) => entry.page)),
      readers,
      everyone: access.levels[0],
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Existing Roles
// ---------------------------------------------------------------------------------------------

/**
 * For each existing Role the source is mapped onto, or a page grants to, the members the source does not name and the
 * pages they get more than everyone does. Members mapped to a source person show in the page rows instead.
 */
export function existingRoleAccessOf(proven: readonly ProvenPage[], world: AccessWorld, facts: AccessFacts, budget: AccessBudget): ExistingRoleAccess[] {
  const { everyoneRoleId, stewardRoleId } = world.universe;
  const factRoles = new Map(facts.roles.map((role) => [role.roleId, role]));
  const targets = new Set<TargetId>(world.mappedRoleIds);
  const pagesByRole = new Map<TargetId, Map<PositiveLevel, ReportPage[]>>();
  for (const {
    page,
    access: { bindings },
  } of proven) {
    const everyone = bindings.find((binding) => binding.principalType === 'role' && binding.principalId === everyoneRoleId)?.level ?? 'none';
    for (const binding of bindings) {
      if (binding.principalType !== 'role') continue;
      const roleId = binding.principalId;
      if (!factRoles.has(roleId)) continue;
      targets.add(roleId);
      const level = binding.level as PositiveLevel;
      if (compareLevel(level, everyone) <= 0) continue;
      const levels = pagesByRole.get(roleId) ?? new Map<PositiveLevel, ReportPage[]>();
      const pages = levels.get(level) ?? [];
      budget.hold(page.ref);
      pages.push(page);
      levels.set(level, pages);
      pagesByRole.set(roleId, levels);
    }
  }
  targets.delete(everyoneRoleId);
  targets.delete(stewardRoleId);
  return [...targets].sort(compareUtf8).map((roleId) => {
    const members = facts.actors
      .filter((actor) => actor.roleIds.includes(roleId) && !world.plannedUserIds.has(actor.userId))
      .map(({ userId, name, status }) => ({ userId, name, status }));
    for (const member of members) budget.hold(member.userId, member.name);
    const levels = pagesByRole.get(roleId);
    return {
      roleId,
      name: factRoles.get(roleId)?.name ?? '',
      members,
      levels: (['read', 'comment', 'edit', 'manage'] as const).flatMap((level) => {
        const pages = levels?.get(level);
        return pages ? [{ level, pages: sortByRef(pages) }] : [];
      }),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Undecided pages
// ---------------------------------------------------------------------------------------------

/**
 * Why a page is still undecided: each subject the translation could not express, or, when a decision is missing, each
 * descriptor whose source value is unknown, split or (for a file or past revision) unlike the page's.
 */
export function levelDifferencesOf(
  source: PageSource,
  computation: Extract<PageAccessComputation, { kind: 'unresolved' }>,
  world: AccessWorld,
  budget: AccessBudget,
): AccessLevelDifference[] {
  const page = source.ref;
  const sources = new Map(computation.expected.sources.map((entry) => [entry.subject as string, entry]));
  const out = new Map<string, AccessLevelDifference>();
  const principalOf = (descriptor: (typeof computation.expected.descriptors)[number]) =>
    descriptor.kind === 'baseline'
      ? { principal: 'everyone' as const, targetId: null, name: null }
      : descriptor.kind === 'role'
        ? { principal: 'role' as const, targetId: descriptor.roleId, name: world.roles.get(descriptor.roleId)?.name ?? null }
        : { principal: 'person' as const, targetId: descriptor.userId, name: world.people.get(descriptor.userId)?.name ?? null };
  const add = (
    subject: AccessSubject,
    descriptor: (typeof computation.expected.descriptors)[number],
    outcomes: readonly Readonly<{ ref: PlanRef | null; level: Level | null }>[],
    candidate: Level | null,
  ) => {
    const { principal, targetId, name } = principalOf(descriptor);
    const key = `${subject}\0${principal}\0${targetId}`;
    if (out.has(key)) return;
    budget.hold(key);
    out.set(key, {
      page,
      subject,
      principal,
      targetId,
      ref: outcomes.find((outcome) => outcome.ref !== null)?.ref ?? null,
      name,
      expected: outcomes.map((outcome) => outcome.level),
      candidate,
    });
  };

  for (const problem of computation.problems) add(page, problem.descriptor, problem.source, problem.candidate);
  if (computation.problems.length === 0) {
    const pageEntry = sources.get(page);
    const subjects = new Set<AccessSubject>(computation.missing.flatMap((missing) => missing.subjects));
    if (computation.missing.some((missing) => missing.kind === 'differentHistory')) {
      for (const revision of source.revisions) if (!revision.current) subjects.add(revision.ref as BundleRef<'revision'>);
    }
    for (const subject of [...subjects].sort(compareUtf8)) {
      const entry = sources.get(subject);
      if (!entry) continue;
      computation.expected.descriptors.forEach((descriptor, i) => {
        const outcomes = entry.outcomes[i];
        const levels = outcomes.map((outcome) => outcome.level);
        const unlike = subject !== page && !!pageEntry && (entry.values[i].lo !== pageEntry.values[i].lo || entry.values[i].hi !== pageEntry.values[i].hi);
        if (levels.includes(null) || new Set(levels).size > 1 || unlike) add(subject, descriptor, outcomes, null);
      });
    }
  }
  return [...out.values()].sort(
    (a, b) => compareUtf8(a.subject, b.subject) || compareUtf8(a.principal, b.principal) || compareUtf8(a.targetId ?? '', b.targetId ?? ''),
  );
}

/**
 * What the data import's pages grant on the target wiki: the access the source gave, the bindings that reproduce it,
 * and the proof that the request evaluation agrees. Every function is a pure function of its arguments.
 *
 * Anything that cannot be told from the source is not readable: it is either a decision an operator still owes or a
 * level of `none`, never a guess.
 */
import { type BundleManifest, type BundleRef, canonicalJson, sha256Hex } from '@crowi/import-contract';
import { type CanonicalBindingDigest, type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import { compareLevel, maxLevel } from 'src/models/page-permission-level';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import { checkPageAccessBindingShapes, type UnvalidatedBinding } from 'src/service/page-access/policy-bindings';
import type {
  AccessChoices,
  AccessDescriptor,
  AccessKind,
  AccessSubject,
  AccessUniverse,
  Level,
  PageAccessInput,
  PageAccessSource,
  PositiveLevel,
  ReaderSet,
  SourceAccess,
  SourceOutcome,
  SyntheticAccessRole,
} from './access-types';
import { compareUtf8, sortByRef } from './plan-allocation';
import { IMPORT_PLAN_LIMITS, type PlanRef, type TargetId } from './plan-types';

/** How many steward candidates are searched for an active manager: the same 20 batches of 50 the Role witness reads. */
export const ACCESS_WITNESS_CANDIDATE_LIMIT = 1000;

/** The source's level of one subject, from the lowest to the highest value it may hold; `null` is unknown. */
type Interval = Readonly<{ lo: Level | null; hi: Level | null }>;
type Value = Readonly<{ lo: Level; hi: Level }>;

type MissingDecision = Readonly<{ kind: AccessKind; subjects: readonly AccessSubject[]; reason: 'unknown' | 'conflicting' }>;
type AppliedDecision = Readonly<{ kind: AccessKind; choice: NonNullable<AccessChoices[AccessKind]>; subjects: readonly AccessSubject[] }>;

export type ExpectedPageAccess = Readonly<{
  descriptors: readonly AccessDescriptor[];
  /** The source values of the page, each attachment and each past revision, in descriptor order. */
  sources: readonly Readonly<{ subject: AccessSubject; outcomes: readonly (readonly SourceOutcome[])[]; values: readonly Interval[] }>[];
  missing: readonly MissingDecision[];
  applied: readonly AppliedDecision[];
  historyChoice: 'all' | 'current-only';
  replaced: boolean;
  /** The readers that replace the source's access, when `replaced`. */
  replacement: ReaderSet | null;
  /** Per descriptor, after the restrictions and before the steward; `null` while a decision is missing. */
  values: readonly Value[] | null;
  stewards: readonly boolean[];
}>;

type ProblemReason = 'conflicting-source' | 'role-below-everyone' | 'suspended-exceeds' | 'not-expressible';

type AccessProblem = Readonly<{
  reason: ProblemReason;
  descriptor: AccessDescriptor;
  source: readonly SourceOutcome[];
  candidate: Level | null;
}>;

type ComputedSyntheticRole = SyntheticAccessRole & Readonly<{ userIds: readonly TargetId[]; level: PositiveLevel }>;

export type PageAccessComputation =
  | Readonly<{ kind: 'unresolved'; expected: ExpectedPageAccess; missing: readonly MissingDecision[]; problems: readonly AccessProblem[] }>
  | Readonly<{
      kind: 'resolved';
      expected: ExpectedPageAccess;
      everyone: Level;
      roles: readonly Readonly<{ roleId: TargetId; level: PositiveLevel }>[];
      individuals: readonly Readonly<{ userId: TargetId; level: Level }>[];
      synthetic: readonly ComputedSyntheticRole[];
      /** The level each descriptor must hold on the target wiki. */
      levels: readonly Level[];
      narrowed: boolean;
      applied: readonly AppliedDecision[];
      activationIncreases: readonly Readonly<{ userId: TargetId; before: Level; after: Level }>[];
    }>;

type ProofSubject = Readonly<{ userId: TargetId | null; roleIds: readonly TargetId[]; level: Level }>;

export type PageAccessProofResult =
  | Readonly<{
      kind: 'proven';
      bindings: readonly CanonicalPageAccessBinding[];
      bindingDigest: CanonicalBindingDigest;
      subjects: readonly ProofSubject[];
    }>
  | Readonly<{ kind: 'binding-limit'; observed: number }>
  | Readonly<{ kind: 'steward-unusable' }>
  | Readonly<{ kind: 'mismatch'; subjects: readonly ProofSubject[] }>;

export function hasRecordedSignedInAccess(manifest: BundleManifest): boolean {
  const { selection } = manifest.extraction;
  return (
    manifest.source.kind === 'confluence' &&
    manifest.source.adapter.name === '@crowi/plugin-import-confluence' &&
    typeof selection === 'object' &&
    selection !== null &&
    !Array.isArray(selection) &&
    Object.hasOwn(selection, 'permissions') &&
    selection.permissions === 'record'
  );
}

const readable = (level: Level | null): boolean => level !== null && compareLevel(level, 'read') >= 0;
const minLevel = (a: Level, b: Level): Level => (compareLevel(a, b) <= 0 ? a : b);
const combine = (a: Level | null, b: Level | null, pick: (x: Level, y: Level) => Level): Level | null => (a === null || b === null ? null : pick(a, b));
const span = (values: readonly (Level | null)[]): Interval => ({
  lo: values.reduce((a, b) => combine(a, b, minLevel)),
  hi: values.reduce((a, b) => combine(a, b, maxLevel)),
});
const sortedUnique = <T extends string>(values: readonly T[]): T[] => [...new Set(values)].sort(compareUtf8);

// ---------------------------------------------------------------------------------------------
// The universe
// ---------------------------------------------------------------------------------------------

type ActorEntry = AccessUniverse['actors'][number];
type RoleEntry = AccessUniverse['roles'][number];

type Universe = Readonly<{
  source: AccessUniverse;
  actors: readonly ActorEntry[];
  roles: readonly RoleEntry[];
  actorById: ReadonlyMap<TargetId, ActorEntry>;
  roleById: ReadonlyMap<TargetId, RoleEntry>;
  personRefs: readonly BundleRef<'person'>[];
  roleRefs: readonly BundleRef<'role'>[];
  descriptors: readonly AccessDescriptor[];
  /** Where the actors start in `descriptors`: after the baseline and the Roles. */
  actorsAt: number;
  /** The target Roles each descriptor holds, without `everyone`. */
  held: readonly (readonly TargetId[])[];
  stewards: readonly boolean[];
}>;

function readUniverse(source: AccessUniverse): Universe {
  const { everyoneRoleId, stewardRoleId } = source;
  const actors = [...source.actors].sort((a, b) => compareUtf8(a.userId, b.userId));
  const roles = [...source.roles].sort((a, b) => compareUtf8(a.roleId, b.roleId));
  const roleById = new Map(roles.map((role) => [role.roleId, role]));
  if (stewardRoleId !== everyoneRoleId && !roleById.has(stewardRoleId)) throw new Error('import access: the steward Role is not among the Roles');

  const descriptors: AccessDescriptor[] = [
    { kind: 'baseline' },
    ...roles.map((role) => ({ kind: 'role' as const, roleId: role.roleId })),
    ...actors.map((actor) => ({ kind: 'actor' as const, userId: actor.userId })),
  ];
  const held: TargetId[][] = [
    [],
    ...roles.map((role) => [role.roleId]),
    ...actors.map((actor) => {
      const ids = sortedUnique(actor.roleIds).filter((id) => id !== everyoneRoleId);
      for (const id of ids) if (!roleById.has(id)) throw new Error('import access: an actor holds a Role that does not exist');
      return ids;
    }),
  ];
  return {
    source,
    actors,
    roles,
    actorById: new Map(actors.map((actor) => [actor.userId, actor])),
    roleById,
    personRefs: sortedUnique(actors.flatMap((actor) => actor.sourceRefs)),
    roleRefs: sortedUnique(roles.flatMap((role) => role.sourceRefs)),
    descriptors,
    actorsAt: 1 + roles.length,
    held,
    stewards: held.map((ids) => stewardRoleId === everyoneRoleId || ids.includes(stewardRoleId)),
  };
}

// ---------------------------------------------------------------------------------------------
// One source record (E-3 to E-5)
// ---------------------------------------------------------------------------------------------

type RecordFacts = Readonly<{
  access: SourceAccess;
  persons: ReadonlyMap<string, Level>;
  roles: ReadonlyMap<string, Level>;
  boundPersons: ReadonlySet<string>;
  relatedPersons: ReadonlySet<string>;
  relatedRoles: ReadonlySet<string>;
  baseline: Level | null;
}>;

function factsOf(access: SourceAccess): RecordFacts {
  const persons = new Map<string, Level>();
  const roles = new Map<string, Level>();
  const boundPersons = new Set<string>();
  const relatedPersons = new Set<string>();
  const relatedRoles = new Set<string>();
  for (const principal of access.expectedAccess?.principals ?? []) {
    if (principal.principal === 'person') {
      persons.set(principal.ref, principal.level);
      relatedPersons.add(principal.ref);
    } else {
      roles.set(principal.ref, principal.level);
      relatedRoles.add(principal.ref);
    }
  }
  for (const binding of access.bindings) {
    if (binding.principal === 'person') {
      boundPersons.add(binding.ref);
      relatedPersons.add(binding.ref);
    } else if (binding.principal === 'role') relatedRoles.add(binding.ref);
  }
  return { access, persons, roles, boundPersons, relatedPersons, relatedRoles, baseline: access.expectedAccess?.everyone ?? null };
}

function roleValue(facts: RecordFacts, ref: string): Level | null {
  if (!facts.access.expectedAccess) return null;
  return facts.roles.get(ref) ?? (facts.relatedRoles.has(ref) ? null : facts.baseline);
}

/** `other` is the record this one is compared with: a principal only it names is not guessed from here. */
function personValue(universe: Universe, facts: RecordFacts, ref: BundleRef<'person'>, other?: RecordFacts): Level | null {
  if (!facts.access.expectedAccess) return null;
  const listed = facts.persons.get(ref);
  if (listed !== undefined) return listed;
  if (facts.boundPersons.has(ref) || other?.relatedPersons.has(ref)) return null;
  const related = sortedUnique(universe.source.sourceRoles.get(ref) ?? []).filter((role) => facts.relatedRoles.has(role) || other?.relatedRoles.has(role));
  if (related.length === 0) return facts.baseline;
  return related.length === 1 ? roleValue(facts, related[0]) : null;
}

type RecordClass = 'complete' | 'signed-in' | 'unknown';

function classify(universe: Universe, facts: RecordFacts): RecordClass {
  const { coverage, expectedAccess } = facts.access;
  if (!expectedAccess || expectedAccess.everyone === null) return 'unknown';
  const roleRefs = new Set<string>([...universe.roleRefs, ...facts.relatedRoles]);
  const personRefs = new Set<string>([...universe.personRefs, ...facts.relatedPersons]);
  const determined =
    [...roleRefs].every((ref) => roleValue(facts, ref) !== null) &&
    [...personRefs].every((ref) => personValue(universe, facts, ref as BundleRef<'person'>) !== null);
  if (!determined) return 'unknown';
  if (coverage === 'complete' && expectedAccess.anonymous !== null && expectedAccess.linkClaimant !== null) return 'complete';
  return coverage === 'partial' && universe.source.recordedAccessEligible ? 'signed-in' : 'unknown';
}

type Side = Readonly<{ values: readonly Interval[]; outcomes: readonly (readonly SourceOutcome[])[] }>;

/** The values and source outcomes of every descriptor under one record (E-6 without a ReaderSet, E-12). */
function sideOf(universe: Universe, facts: RecordFacts, other?: RecordFacts): Side {
  const baseline = facts.baseline;
  const plain: Interval = { lo: baseline, hi: baseline };
  const roleInterval = new Map<TargetId, Interval>();
  const values: Interval[] = [plain];
  const outcomes: SourceOutcome[][] = [[{ ref: null, level: baseline }]];

  for (const role of universe.roles) {
    const refs = sortedUnique(role.sourceRefs);
    const found = refs.map((ref) => ({ ref, level: roleValue(facts, ref) }));
    const interval = found.length === 0 ? plain : span(found.map((entry) => entry.level));
    roleInterval.set(role.roleId, interval);
    values.push(interval);
    outcomes.push(found.length === 0 ? [{ ref: null, level: baseline }] : found);
  }
  universe.actors.forEach((actor, offset) => {
    const refs = sortedUnique(actor.sourceRefs);
    if (refs.length > 0) {
      const found = refs.map((ref) => ({ ref, level: personValue(universe, facts, ref, other) }));
      values.push(span(found.map((entry) => entry.level)));
      outcomes.push(found);
      return;
    }
    const held = universe.held[universe.actorsAt + offset];
    let lo = baseline;
    let hi = baseline;
    for (const roleId of held) {
      const interval = roleInterval.get(roleId) as Interval;
      lo = combine(lo, interval.lo, maxLevel);
      hi = combine(hi, interval.hi, maxLevel);
    }
    values.push({ lo, hi });
    const inherited = held.flatMap((roleId) => (universe.roleById.get(roleId) as RoleEntry).sourceRefs).map((ref) => ({ ref, level: roleValue(facts, ref) }));
    outcomes.push([{ ref: null, level: baseline }, ...sortByRef(inherited)]);
  });
  return { values, outcomes };
}

// ---------------------------------------------------------------------------------------------
// ReaderSets (E-6, E-7)
// ---------------------------------------------------------------------------------------------

/** Roles in id order, so that two ReaderSets naming the same readers are equal and results do not depend on input order. */
function canonicalReaders(universe: Universe, readers: ReaderSet): ReaderSet {
  const roles = [...(readers.roles ?? [])].sort((a, b) => compareUtf8(a.id, b.id));
  for (const [index, role] of roles.entries()) {
    if (!universe.roleById.has(role.id)) throw new Error('import access: a ReaderSet names a Role that does not exist');
    if (index > 0 && roles[index - 1].id === role.id) throw new Error('import access: a ReaderSet names a Role twice');
  }
  return { ...(readers.everyone ? { everyone: readers.everyone } : {}), roles: roles.map(({ id, level }) => ({ id, level })) };
}

/** Both sets must be canonical. */
const sameReaders = (a: ReaderSet, b: ReaderSet): boolean => JSON.stringify(a) === JSON.stringify(b);

function readersValues(universe: Universe, readers: ReaderSet): Value[] {
  const levels = new Map((readers.roles ?? []).map((role) => [role.id, role.level]));
  return universe.held.map((held) => {
    let level: Level = readers.everyone ?? 'none';
    for (const roleId of held) level = maxLevel(level, levels.get(roleId) ?? 'none');
    return { lo: level, hi: level };
  });
}

// ---------------------------------------------------------------------------------------------
// E: expected access and decisions
// ---------------------------------------------------------------------------------------------

type PageDecision = Readonly<{ replacement: ReaderSet | null; missing: MissingDecision[]; applied: AppliedDecision[] }>;

function decidePage(universe: Universe, page: PageAccessSource, pageClass: RecordClass): PageDecision {
  const expected = page.access.expectedAccess;
  const needUnknown = pageClass !== 'complete' || page.permissionLoss;
  const needPublic = expected !== null && (readable(expected.anonymous) || readable(expected.linkClaimant));
  const { decisions } = page;
  const unknownPages =
    decisions.unknownPages && decisions.unknownPages.choice !== 'use-recorded-access'
      ? { from: decisions.unknownPages.from, choice: canonicalReaders(universe, decisions.unknownPages.choice) }
      : decisions.unknownPages;
  const publicPages = decisions.publicPages && canonicalReaders(universe, decisions.publicPages);
  const subjects = [page.page];
  const missing: MissingDecision[] = [];
  const applied: AppliedDecision[] = [];
  const missingOf = (kind: AccessKind, reason: MissingDecision['reason']) => missing.push({ kind, subjects, reason });
  const appliedOf = (kind: AccessKind, choice: AppliedDecision['choice']) => applied.push({ kind, choice, subjects });
  const conflict = (): PageDecision => {
    missingOf('unknownPages', 'conflicting');
    missingOf('publicPages', 'conflicting');
    return { replacement: null, missing, applied: [] };
  };

  if (needUnknown) {
    const recordedUsable = !needPublic && (pageClass === 'complete' || pageClass === 'signed-in');
    const usable = unknownPages !== undefined && (unknownPages.choice !== 'use-recorded-access' || recordedUsable);
    if (!usable) missingOf('unknownPages', 'unknown');
    if (needPublic && !publicPages) missingOf('publicPages', 'unknown');
    if (missing.length > 0) return { replacement: null, missing, applied };
    const { choice } = unknownPages as NonNullable<typeof unknownPages>;
    if (needPublic) {
      const readers = publicPages as ReaderSet;
      if (choice === 'use-recorded-access' || !sameReaders(choice, readers)) return conflict();
      appliedOf('unknownPages', choice);
      appliedOf('publicPages', readers);
      return { replacement: readers, missing, applied };
    }
    appliedOf('unknownPages', choice);
    return { replacement: choice === 'use-recorded-access' ? null : choice, missing, applied };
  }

  const exception = unknownPages && unknownPages.from === 'exception' && unknownPages.choice !== 'use-recorded-access' ? unknownPages.choice : null;
  if (needPublic) {
    if (!publicPages) {
      missingOf('publicPages', 'unknown');
      return { replacement: null, missing, applied };
    }
    if (exception && !sameReaders(exception, publicPages)) return conflict();
    if (exception) appliedOf('unknownPages', exception);
    appliedOf('publicPages', publicPages);
    return { replacement: publicPages, missing, applied };
  }
  if (exception) appliedOf('unknownPages', exception);
  return { replacement: exception, missing, applied };
}

function expectedRoot(universe: Universe): ExpectedPageAccess {
  return {
    descriptors: universe.descriptors,
    sources: [],
    missing: [],
    applied: [],
    historyChoice: 'all',
    replaced: false,
    replacement: null,
    values: universe.descriptors.map(() => ({ lo: 'none', hi: 'none' })),
    stewards: universe.stewards,
  };
}

function expectedOf(universe: Universe, page: PageAccessInput): ExpectedPageAccess {
  if (page.page === 'helper/root') return expectedRoot(universe);
  const source = page as PageAccessSource;
  const pageFacts = factsOf(source.access);
  const recorded = sideOf(universe, pageFacts);
  const decision = decidePage(universe, source, classify(universe, pageFacts));
  const { replacement, missing, applied } = decision;
  const start: readonly Interval[] = replacement ? readersValues(universe, replacement) : recorded.values;
  const sources: ExpectedPageAccess['sources'][number][] = [{ subject: source.page, ...recorded }];
  const restrictions: boolean[][] = [];
  const descriptorIndexes = universe.descriptors.map((_, index) => index);

  /** The record and the page's values beside it, as E-5 compares them; a replaced page compares its readers. */
  const compare = (access: SourceAccess) => {
    const facts = factsOf(access);
    return {
      recordClass: classify(universe, facts),
      side: sideOf(universe, facts, replacement ? undefined : pageFacts),
      pageValues: replacement ? start : sideOf(universe, pageFacts, facts).values,
    };
  };
  const known = (interval: Interval): boolean => interval.lo !== null && interval.hi !== null;

  const unfollowed: BundleRef<'attachment'>[] = [];
  const decided: BundleRef<'attachment'>[] = [];
  for (const attachment of sortByRef(source.attachments)) {
    const { side, pageValues, recordClass } = compare(attachment.access);
    sources.push({ subject: attachment.ref, ...side });
    const follows =
      !attachment.permissionLoss &&
      recordClass === 'complete' &&
      descriptorIndexes.every((i) => known(pageValues[i]) && known(side.values[i]) && (!readable(start[i].hi) || readable(side.values[i].lo)));
    if (follows) continue;
    const choice = source.decisions.differentFiles;
    if (!choice) {
      unfollowed.push(attachment.ref);
      continue;
    }
    decided.push(attachment.ref);
    if (choice === 'narrow-page') restrictions.push(side.values.map((value) => recordClass !== 'unknown' && readable(value.lo)));
  }
  if (unfollowed.length > 0) missing.push({ kind: 'differentFiles', subjects: unfollowed, reason: 'unknown' });
  if (decided.length > 0) applied.push({ kind: 'differentFiles', choice: source.decisions.differentFiles as 'like-page' | 'narrow-page', subjects: decided });

  const revisions = sortByRef(source.pastRevisions).map((revision) => {
    const compared = compare(revision.access);
    sources.push({ subject: revision.ref, ...compared.side });
    return compared;
  });
  const sameReadSet =
    source.historyAccess === 'same-as-page' &&
    universe.source.historyAvailable &&
    !source.historyDiagnostic &&
    revisions.every(
      ({ side, pageValues, recordClass }) =>
        recordClass === 'complete' &&
        descriptorIndexes.every(
          (i) =>
            known(pageValues[i]) &&
            known(side.values[i]) &&
            readable(start[i].lo) === readable(side.values[i].lo) &&
            readable(start[i].hi) === readable(side.values[i].hi),
        ),
    );

  let historyChoice: 'all' | 'current-only' = 'all';
  if (!sameReadSet) {
    const choice = source.decisions.differentHistory;
    if (!choice) {
      historyChoice = 'current-only';
      missing.push({ kind: 'differentHistory', subjects: [source.page], reason: 'unknown' });
    } else {
      applied.push({ kind: 'differentHistory', choice, subjects: [source.page] });
      if (choice === 'current-only') historyChoice = 'current-only';
      if (choice === 'narrow-page') {
        for (const { side, recordClass } of revisions) restrictions.push(side.values.map((value) => recordClass === 'complete' && readable(value.lo)));
      }
    }
  }

  const values =
    missing.length > 0
      ? null
      : start.map((interval, i): Value => {
          if (!restrictions.every((allowed) => allowed[i])) return { lo: 'none', hi: 'none' };
          if (interval.lo === null || interval.hi === null) throw new Error('import access: a decided page has an unknown value');
          return { lo: interval.lo, hi: interval.hi };
        });
  return {
    descriptors: universe.descriptors,
    sources,
    missing,
    applied,
    historyChoice,
    replaced: replacement !== null,
    replacement,
    values,
    stewards: universe.stewards,
  };
}

export function computeExpectedAccess(universe: AccessUniverse, page: PageAccessInput): ExpectedPageAccess {
  return expectedOf(readUniverse(universe), page);
}

// ---------------------------------------------------------------------------------------------
// T: translation into bindings
// ---------------------------------------------------------------------------------------------

export function computePageAccess(universe: AccessUniverse, page: PageAccessInput): PageAccessComputation {
  const world = readUniverse(universe);
  const expected = expectedOf(world, page);
  const { values, stewards } = expected;
  if (values === null) return { kind: 'unresolved', expected, missing: expected.missing, problems: [] };

  const { everyoneRoleId, stewardRoleId } = universe;
  const source = page.page === 'helper/root' ? null : (page as PageAccessSource);
  const { actorsAt } = world;
  const roleIndex = new Map(world.roles.map((role, index) => [role.roleId, 1 + index]));
  const actorAt = (index: number): ActorEntry | null => (index >= actorsAt ? world.actors[index - actorsAt] : null);
  const exactCapable = (index: number): boolean => {
    const actor = actorAt(index);
    return actor !== null && actor.active && actor.sourceRefs.length > 0;
  };
  const suspendedSourced = (index: number): boolean => {
    const actor = actorAt(index);
    return actor !== null && !actor.active && actor.sourceRefs.length > 0;
  };

  const grants = new Map<TargetId, PositiveLevel>();
  const offer = (roleId: TargetId, level: Level) => {
    if (level !== 'none') grants.set(roleId, level);
  };
  offer(everyoneRoleId, values[0].lo);
  const named = expected.replacement
    ? (expected.replacement.roles ?? []).map((role) => role.id)
    : world.roles.filter((role) => role.sourceRefs.length > 0).map((role) => role.roleId);
  for (const roleId of named) offer(roleId, values[roleIndex.get(roleId) as number].lo);
  grants.set(stewardRoleId, 'manage');

  const holds = (index: number, roleId: TargetId): boolean => roleId === everyoneRoleId || world.held[index].includes(roleId);
  const valueOf = (index: number): Level => {
    let level: Level = grants.get(everyoneRoleId) ?? 'none';
    for (const roleId of world.held[index]) level = maxLevel(level, grants.get(roleId) ?? 'none');
    return level;
  };

  const outcomes = expected.sources[0]?.outcomes;
  const problems: AccessProblem[] = [];
  const exceeding: number[] = [];
  world.descriptors.forEach((descriptor, i) => {
    if (stewards[i]) return;
    const { lo, hi } = values[i];
    const candidate = valueOf(i);
    const actor = actorAt(i);
    let reason: ProblemReason | null = null;
    if (lo !== hi) reason = 'conflicting-source';
    else if (descriptor.kind === 'role' && compareLevel(lo, values[0].lo) < 0) reason = 'role-below-everyone';
    else if (actor && !actor.active && compareLevel(candidate, lo) > 0) reason = 'suspended-exceeds';
    else if (!exactCapable(i) && candidate !== lo && !(suspendedSourced(i) && compareLevel(candidate, lo) < 0)) reason = 'not-expressible';
    if (!reason) return;
    if (reason === 'suspended-exceeds') exceeding.push(i);
    problems.push({
      reason,
      descriptor,
      source: expected.replaced || !outcomes ? [{ ref: null, level: lo }] : outcomes[i],
      candidate,
    });
  });

  const choice = source?.decisions.cannotExpress;
  const narrowed = problems.length > 0 && choice === 'narrow-page';
  const activated = problems.length > 0 && choice === 'allow-when-activated' && problems.every((problem) => problem.reason === 'suspended-exceeds');
  if (problems.length > 0 && !narrowed && !activated) {
    const missing: MissingDecision[] = [...expected.missing, { kind: 'cannotExpress', subjects: [(source as PageAccessSource).page], reason: 'unknown' }];
    return { kind: 'unresolved', expected, missing, problems };
  }
  const applied = [...expected.applied];
  if (narrowed || activated) {
    applied.push({ kind: 'cannotExpress', choice: choice as 'narrow-page' | 'allow-when-activated', subjects: [(source as PageAccessSource).page] });
  }

  const activationIncreases: { userId: TargetId; before: Level; after: Level }[] = [];
  const activatedAt = new Set<number>();
  if (activated) {
    for (const i of exceeding) {
      activatedAt.add(i);
      activationIncreases.push({ userId: (actorAt(i) as ActorEntry).userId, before: values[i].lo, after: valueOf(i) });
    }
  }

  if (narrowed) {
    for (const [roleId, level] of [...grants]) {
      if (roleId === stewardRoleId) continue;
      const cap = world.descriptors.reduce<Level>(
        (lowest, _, i) => (!stewards[i] && !exactCapable(i) && holds(i, roleId) ? minLevel(lowest, values[i].lo) : lowest),
        level,
      );
      if (cap === 'none') grants.delete(roleId);
      else grants.set(roleId, cap);
    }
  }

  const levels = world.descriptors.map((_, i): Level => {
    if (stewards[i]) return 'manage';
    if (activatedAt.has(i)) return valueOf(i);
    if (narrowed && !exactCapable(i) && !suspendedSourced(i)) return valueOf(i);
    return values[i].lo;
  });

  const boundRefs = expected.replaced || !source ? new Set<string>() : factsOf(source.access).boundPersons;
  const bound = (actor: ActorEntry): boolean => actor.sourceRefs.some((ref) => boundRefs.has(ref));

  const individuals: { userId: TargetId; level: Level }[] = [];
  const grouped = new Map<PositiveLevel, ActorEntry[]>();
  world.actors.forEach((actor, offset) => {
    const i = actorsAt + offset;
    if (stewards[i] || activatedAt.has(i)) return;
    const level = levels[i];
    if (exactCapable(i)) {
      if (bound(actor) || valueOf(i) !== level) individuals.push({ userId: actor.userId, level });
    } else if (suspendedSourced(i) && level !== 'none' && (bound(actor) || compareLevel(valueOf(i), level) < 0)) {
      const members = grouped.get(level);
      if (members) members.push(actor);
      else grouped.set(level, [actor]);
    }
  });

  const synthetic = [...grouped].map(([level, members]): ComputedSyntheticRole => {
    const people = members.map((actor) => sortedUnique(actor.sourceRefs)[0] as PlanRef).sort(compareUtf8);
    const digest = sha256Hex(canonicalJson(['individual-access', people], IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes));
    return {
      ref: `helper/role/${digest}`,
      name: `People with individual access #${digest.slice(0, 8)}`,
      people,
      userIds: members.map((actor) => actor.userId),
      level,
    };
  });

  return {
    kind: 'resolved',
    expected,
    everyone: grants.get(everyoneRoleId) ?? 'none',
    roles: [...grants]
      .filter(([roleId]) => roleId !== everyoneRoleId)
      .sort(([a], [b]) => compareUtf8(a, b))
      .map(([roleId, level]) => ({ roleId, level })),
    individuals,
    synthetic: sortByRef(synthetic),
    levels,
    narrowed,
    applied,
    activationIncreases,
  };
}

/** The synthetic Roles of every page, one per set of people. */
export function collectSyntheticAccessRoles(computations: readonly PageAccessComputation[]): SyntheticAccessRole[] {
  const roles = new Map<PlanRef, SyntheticAccessRole>();
  for (const computation of computations) {
    if (computation.kind !== 'resolved') continue;
    for (const { ref, name, people } of computation.synthetic) roles.set(ref, { ref, name, people });
  }
  return sortByRef([...roles.values()]);
}

// ---------------------------------------------------------------------------------------------
// V: proof
// ---------------------------------------------------------------------------------------------

/** The smallest 24-digit hex that names no user in `taken`. */
function unusedUserId(taken: ReadonlySet<string>): TargetId {
  for (let n = 0; ; n++) {
    const id = n.toString(16).padStart(24, '0');
    if (!taken.has(id)) return id;
  }
}

export function provePageAccess(
  universe: AccessUniverse,
  page: PageAccessInput,
  computation: PageAccessComputation,
  synthetic: readonly Readonly<{ roleId: TargetId; userIds: readonly TargetId[] }>[],
  syntheticRoleIds: ReadonlyMap<PlanRef, TargetId>,
): PageAccessProofResult {
  if (computation.kind !== 'resolved') throw new Error('import access: an unresolved page has nothing to prove');
  const world = readUniverse(universe);
  const { everyoneRoleId, stewardRoleId } = universe;

  const syntheticById = new Map<TargetId, readonly TargetId[]>();
  const memberships = new Map<TargetId, TargetId[]>();
  for (const { roleId, userIds } of synthetic) {
    if (roleId === everyoneRoleId || world.roleById.has(roleId) || syntheticById.has(roleId)) {
      throw new Error('import access: a synthetic Role id is already in use');
    }
    syntheticById.set(roleId, userIds);
    for (const userId of userIds) {
      if (!world.actorById.has(userId)) throw new Error('import access: a synthetic Role member is not an actor');
      const held = memberships.get(userId);
      if (held) held.push(roleId);
      else memberships.set(userId, [roleId]);
    }
  }
  const syntheticLevels = new Map<TargetId, PositiveLevel>();
  for (const role of computation.synthetic) {
    const roleId = syntheticRoleIds.get(role.ref);
    if (roleId === undefined || !syntheticById.has(roleId)) throw new Error('import access: a synthetic Role has no id');
    syntheticLevels.set(roleId, role.level);
  }

  const raw: UnvalidatedBinding[] = [];
  if (computation.everyone !== 'none') raw.push({ principalType: 'role', principalId: everyoneRoleId, level: computation.everyone });
  for (const { roleId, level } of computation.roles) {
    if (level !== computation.everyone || roleId === stewardRoleId) raw.push({ principalType: 'role', principalId: roleId, level });
  }
  for (const [roleId, level] of syntheticLevels) raw.push({ principalType: 'role', principalId: roleId, level });
  for (const { userId, level } of computation.individuals) raw.push({ principalType: 'user', principalId: userId, level });
  const shapes = checkPageAccessBindingShapes(raw);
  if (shapes.kind === 'limit-exceeded') return { kind: 'binding-limit', observed: raw.length };
  if (shapes.kind !== 'ok') throw new Error(`import access: invalid bindings (${shapes.errors.map((error) => error.code).join(', ')})`);
  const { sorted: bindings, digest: bindingDigest } = canonicalizeBindings(shapes.candidates.map((candidate) => candidate.binding));

  const exactUsers = new Set(bindings.filter((binding) => binding.principalType === 'user').map((binding) => binding.principalId as string));
  const stranger = unusedUserId(new Set([...world.actorById.keys(), ...exactUsers]));
  const { actorsAt } = world;
  type Subject = Readonly<{ userId: TargetId | null; roleIds: readonly TargetId[]; expected: Level; descriptor: number | null }>;
  const singles: (Subject & { roleId: TargetId })[] = [
    ...world.roles.map((role, index) => ({
      roleId: role.roleId,
      userId: stranger,
      roleIds: sortedUnique([everyoneRoleId, role.roleId]),
      expected: computation.levels[1 + index],
      descriptor: 1 + index,
    })),
    ...[...syntheticById.keys()].map((roleId) => ({
      roleId,
      userId: stranger,
      roleIds: sortedUnique([everyoneRoleId, roleId]),
      expected: maxLevel(computation.everyone, syntheticLevels.get(roleId) ?? 'none'),
      descriptor: null,
    })),
  ].sort((a, b) => compareUtf8(a.roleId, b.roleId));
  const subjects: Subject[] = [
    { userId: null, roleIds: [everyoneRoleId], expected: computation.levels[0], descriptor: 0 },
    ...singles,
    ...world.actors.map((actor, offset) => ({
      userId: actor.userId,
      roleIds: sortedUnique([everyoneRoleId, ...actor.roleIds, ...(memberships.get(actor.userId) ?? [])]),
      expected: computation.levels[actorsAt + offset],
      descriptor: actorsAt + offset,
    })),
  ];
  const evaluated = subjects.map((subject) => ({
    ...subject,
    level: evaluateBindingLevel({ userId: subject.userId, roleIds: new Set(subject.roleIds), claimPageIds: new Set() }, bindings, null),
  }));
  const proofSubject = ({ userId, roleIds, level }: ProofSubject): ProofSubject => ({ userId, roleIds, level });

  const wrong = evaluated.filter((subject) => subject.level !== subject.expected);
  if (wrong.length > 0) return { kind: 'mismatch', subjects: wrong.map(proofSubject) };

  const increases = unexplainedIncreases(page, computation, evaluated, actorsAt);
  if (increases.length > 0) return { kind: 'mismatch', subjects: increases.map(proofSubject) };

  if (!bindings.some((binding) => binding.principalType === 'role' && binding.principalId === stewardRoleId && binding.level === 'manage')) {
    return { kind: 'steward-unusable' };
  }
  const manageable = (userId: TargetId): boolean => world.actorById.get(userId)?.active === true;
  const managed =
    stewardRoleId === everyoneRoleId
      ? world.actors.some((actor) => actor.active && !exactUsers.has(actor.userId))
      : [...universe.stewardCandidateUserIds]
          .sort(compareUtf8)
          .filter((userId) => !exactUsers.has(userId))
          .slice(0, ACCESS_WITNESS_CANDIDATE_LIMIT)
          .some(manageable);
  if (!managed) return { kind: 'steward-unusable' };

  return { kind: 'proven', bindings, bindingDigest, subjects: evaluated.map(proofSubject) };
}

/** V-3: subjects who can read a target the source did not clearly let them read, and no decision explains it. */
function unexplainedIncreases<T extends ProofSubject & { descriptor: number | null }>(
  page: PageAccessInput,
  computation: Extract<PageAccessComputation, { kind: 'resolved' }>,
  subjects: readonly T[],
  actorsAt: number,
): T[] {
  const { expected, applied, activationIncreases } = computation;
  if (expected.replaced || page.page === 'helper/root') return [];
  const likePage = (kind: AccessKind) => applied.filter((entry) => entry.kind === kind && entry.choice === 'like-page').flatMap((entry) => entry.subjects);
  const likeFiles = new Set(likePage('differentFiles'));
  const likeHistory = likePage('differentHistory').length > 0;
  const activatedUsers = new Set(activationIncreases.map((entry) => entry.userId));
  const targets = expected.sources.filter(({ subject }) => {
    if (subject.startsWith('attachment/')) return !likeFiles.has(subject);
    if (subject.startsWith('revision/')) return expected.historyChoice === 'all' && !likeHistory;
    return true;
  });
  return subjects.filter((subject) => {
    const i = subject.descriptor;
    if (i === null || !readable(subject.level) || expected.stewards[i]) return false;
    if (i >= actorsAt && subject.userId !== null && activatedUsers.has(subject.userId)) return false;
    return targets.some((target) => !readable(target.values[i].lo));
  });
}

import type { BundleManifest, BundleRef, ImportPermissionBinding } from '@crowi/import-contract';
import { type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import {
  ACCESS_WITNESS_CANDIDATE_LIMIT,
  collectSyntheticAccessRoles,
  computeExpectedAccess,
  computePageAccess,
  hasRecordedSignedInAccess,
  type PageAccessComputation,
  type PageAccessProofResult,
  provePageAccess,
} from './access-computation';
import type { AccessUniverse, ExpandedPageDecisions, Level, PageAccessSource, PositiveLevel, ReaderSet, SourceAccess } from './access-types';

const hex = (n: number) => n.toString(16).padStart(24, '0');
const EVERYONE = hex(0xe0);
const STEWARDS = hex(0xf0);
const STAFF = hex(0xa0);
const HR = hex(0xb0);
const HANAKO = hex(0x101);
const TARO = hex(0x102);
const OUTSIDER = hex(0x103);
const ADMIN = hex(0x1ff);

const PAGE = 'page/p1' as BundleRef<'page'>;
const person = (name: string) => `person/${name}` as BundleRef<'person'>;
const roleRef = (name: string) => `role/${name}` as BundleRef<'role'>;
const file = (name: string) => `attachment/${name}` as BundleRef<'attachment'>;
const past = (name: string) => `revision/${name}` as BundleRef<'revision'>;

type Actor = AccessUniverse['actors'][number];
const actor = (userId: string, roleIds: string[] = [], refs: string[] = [], active = true): Actor => ({
  userId,
  active,
  roleIds,
  sourceRefs: refs.map(person),
});
const ADMIN_ACTOR = actor(ADMIN, [STEWARDS]);

/** Source roles `staff` and `hr` mapped to target Roles, and a steward Role with one active admin. */
function universeOf(actors: Actor[], over: Partial<AccessUniverse> = {}, memberOf: Record<string, string[]> = {}): AccessUniverse {
  return {
    everyoneRoleId: EVERYONE,
    stewardRoleId: STEWARDS,
    recordedAccessEligible: true,
    historyAvailable: true,
    actors: [...actors, ADMIN_ACTOR],
    roles: [
      { roleId: STAFF, sourceRefs: [roleRef('staff')] },
      { roleId: HR, sourceRefs: [roleRef('hr')] },
      { roleId: STEWARDS, sourceRefs: [] },
    ],
    sourceRoles: new Map(Object.entries(memberOf).map(([name, roles]) => [person(name), roles.map(roleRef)])),
    stewardCandidateUserIds: [ADMIN],
    ...over,
  };
}

type Listed = Record<string, Level>;
type RecordSpec = {
  coverage?: SourceAccess['coverage'];
  everyone?: Level | null;
  anonymous?: Level | null;
  linkClaimant?: Level | null;
  roles?: Listed;
  people?: Listed;
  /** People with an individual binding. */
  bound?: Listed;
  boundRoles?: string[];
};
function record(spec: RecordSpec): SourceAccess {
  const roles = Object.entries(spec.roles ?? {});
  const people = Object.entries(spec.people ?? {});
  const bindings: ImportPermissionBinding[] = [
    ...Object.entries(spec.bound ?? {}).map(([name, level]) => ({ principal: 'person' as const, ref: person(name), level })),
    ...(spec.boundRoles ?? []).map((name) => ({ principal: 'role' as const, ref: roleRef(name), level: 'read' as const })),
  ];
  return {
    coverage: spec.coverage ?? 'complete',
    bindings,
    expectedAccess: {
      everyone: spec.everyone === undefined ? 'none' : spec.everyone,
      anonymous: spec.anonymous === undefined ? 'none' : spec.anonymous,
      linkClaimant: spec.linkClaimant === undefined ? 'none' : spec.linkClaimant,
      principals: [
        ...roles.map(([name, level]) => ({ principal: 'role' as const, ref: roleRef(name), level })),
        ...people.map(([name, level]) => ({ principal: 'person' as const, ref: person(name), level })),
      ],
    },
  };
}
const NO_ACCESS: SourceAccess = { coverage: 'absent', expectedAccess: null, bindings: [] };

const pageOf = (access: SourceAccess, over: Partial<PageAccessSource> = {}): PageAccessSource => ({
  page: PAGE,
  access,
  permissionLoss: false,
  historyAccess: 'same-as-page',
  historyDiagnostic: false,
  attachments: [],
  pastRevisions: [],
  decisions: {},
  ...over,
});
const attached = (name: string, access: SourceAccess, permissionLoss = false) => ({ ref: file(name), access, permissionLoss });
const revision = (name: string, access: SourceAccess) => ({ ref: past(name), access });

type Resolved = Extract<PageAccessComputation, { kind: 'resolved' }>;
function resolved(universe: AccessUniverse, page: PageAccessSource): Resolved {
  const out = computePageAccess(universe, page);
  if (out.kind !== 'resolved') throw new Error(`unresolved: ${JSON.stringify(out.missing)}`);
  return out;
}
const unresolved = (universe: AccessUniverse, page: PageAccessSource) => {
  const out = computePageAccess(universe, page);
  if (out.kind !== 'unresolved') throw new Error('resolved');
  return out;
};

/** Ids for the synthetic Roles of one computation, as the caller would allocate them. */
function syntheticOf(computation: PageAccessComputation) {
  if (computation.kind !== 'resolved') throw new Error('unresolved');
  const roles = computation.synthetic.map((role, i) => ({ roleId: hex(0xc00 + i), userIds: role.userIds }));
  const ids = new Map(computation.synthetic.map((role, i) => [role.ref, hex(0xc00 + i)]));
  return { roles, ids };
}
function prove(universe: AccessUniverse, page: PageAccessSource, computation = computePageAccess(universe, page)): PageAccessProofResult {
  const { roles, ids } = syntheticOf(computation);
  return provePageAccess(universe, page, computation, roles, ids);
}
function proven(universe: AccessUniverse, page: PageAccessSource) {
  const out = prove(universe, page);
  if (out.kind !== 'proven') throw new Error(`not proven: ${JSON.stringify(out)}`);
  return out;
}

/** The level a user of the universe holds under proven bindings, with its synthetic memberships. */
function userLevel(universe: AccessUniverse, page: PageAccessSource, userId: string): Level {
  const computation = computePageAccess(universe, page);
  const { roles } = syntheticOf(computation);
  const out = proven(universe, page);
  const found = universe.actors.find((entry) => entry.userId === userId) as Actor;
  const roleIds = new Set([EVERYONE, ...found.roleIds, ...roles.filter((role) => role.userIds.includes(userId)).map((role) => role.roleId)]);
  return evaluateBindingLevel({ userId, roleIds, claimPageIds: new Set() }, out.bindings, null);
}

const expectedLevels = (universe: AccessUniverse, page: PageAccessSource) => {
  const out = computeExpectedAccess(universe, page);
  return Object.fromEntries(
    out.descriptors.map((d, i) => [d.kind === 'baseline' ? 'baseline' : d.kind === 'role' ? d.roleId : d.userId, out.values?.[i] ?? null]),
  );
};
const exactly = (level: Level) => ({ lo: level, hi: level });

const manifest = (over: { kind?: string; adapter?: string; version?: string; selection?: unknown }): BundleManifest =>
  ({
    source: { kind: over.kind ?? 'confluence', adapter: { name: over.adapter ?? '@crowi/plugin-import-confluence', version: over.version ?? '1' } },
    extraction: { selection: 'selection' in over ? over.selection : { permissions: 'record' } },
  }) as unknown as BundleManifest;

describe('AC-1: expected access', () => {
  const hanako = actor(HANAKO, [STAFF], ['hanako']);

  it.each([
    ['no related Role takes everyone', [], 'read'],
    ['one related Role takes its value', ['staff'], 'edit'],
  ])('an omitted person with %s', (_name, roles, level) => {
    const universe = universeOf([hanako], {}, { hanako: roles });
    const page = pageOf(record({ everyone: 'read', roles: { staff: 'edit' } }));
    expect(expectedLevels(universe, page)[HANAKO]).toEqual(exactly(level as Level));
  });

  it('an omitted person with two related Roles is unknown, so the page needs a decision', () => {
    const universe = universeOf([hanako], {}, { hanako: ['staff', 'hr'] });
    const page = pageOf(record({ everyone: 'read', roles: { staff: 'edit', hr: 'read' } }));
    expect(computeExpectedAccess(universe, page).missing).toEqual([{ kind: 'unknownPages', subjects: [PAGE], reason: 'unknown' }]);
  });

  it('a principal named only by a binding is missing from the record and unknown', () => {
    const universe = universeOf([hanako], {}, { hanako: ['staff'] });
    for (const access of [record({ bound: { hanako: 'read' }, roles: { staff: 'read' } }), record({ boundRoles: ['staff'] })]) {
      expect(computeExpectedAccess(universe, pageOf(access)).missing).toEqual([{ kind: 'unknownPages', subjects: [PAGE], reason: 'unknown' }]);
    }
  });

  it('a partial record that lists A with the staff Role only and B with staff and hr is usable for signed-in readers', () => {
    const a = actor(HANAKO, [STAFF], ['hanako']);
    const b = actor(TARO, [STAFF, HR], ['taro']);
    const universe = universeOf([a, b], {}, { hanako: ['staff'], taro: ['staff', 'hr'] });
    const access = record({
      coverage: 'partial',
      anonymous: null,
      linkClaimant: null,
      roles: { staff: 'read', hr: 'edit' },
      people: { taro: 'edit' },
    });
    const page = pageOf(access, { decisions: { unknownPages: { choice: 'use-recorded-access', from: 'default' } } });
    expect(expectedLevels(universe, page)).toMatchObject({ [HANAKO]: exactly('read'), [TARO]: exactly('edit') });
    // Without the operator's choice the partial record is not enough on its own.
    expect(computeExpectedAccess(universe, pageOf(access)).missing).toHaveLength(1);
  });

  it('an attachment that omits a Role the page names follows the page with that Role at everyone', () => {
    const universe = universeOf([actor(HANAKO, [HR], ['hanako'])], {}, { hanako: ['hr'] });
    const page = pageOf(record({ everyone: 'read', roles: { staff: 'read', hr: 'read' } }), {
      attachments: [attached('a', record({ everyone: 'read', roles: { staff: 'read' } }))],
    });
    const out = computeExpectedAccess(universe, page);
    expect(out.missing).toEqual([]);
    expect(out.sources[1].values[0]).toEqual(exactly('read'));
  });

  it('a person only the compared record names is unknown in the attachment, not guessed', () => {
    const universe = universeOf([actor(HANAKO, [], ['hanako'])]);
    const page = pageOf(record({ people: { hanako: 'read' } }), { attachments: [attached('a', record({ everyone: 'read' }))] });
    const out = computeExpectedAccess(universe, page);
    expect(out.sources[1].outcomes[4]).toEqual([{ ref: person('hanako'), level: null }]);
    expect(out.missing).toEqual([{ kind: 'differentFiles', subjects: [file('a')], reason: 'unknown' }]);
  });

  it('a record without expected access is unknown everywhere', () => {
    const universe = universeOf([hanako]);
    const out = computeExpectedAccess(universe, pageOf(NO_ACCESS));
    expect(out.sources[0].outcomes.flat().every((entry) => entry.level === null)).toBe(true);
    expect(out.missing).toEqual([{ kind: 'unknownPages', subjects: [PAGE], reason: 'unknown' }]);
  });

  it.each([
    ['all three conditions hold whatever the adapter version', { version: '99' }, true],
    ['another source kind', { kind: 'notion' }, false],
    ['another adapter', { adapter: 'other' }, false],
    ['a selection without permissions', { selection: {} }, false],
    ['permissions that are not recorded', { selection: { permissions: 'skip' } }, false],
    ['a null selection', { selection: null }, false],
    ['an array selection', { selection: ['record'] }, false],
  ])('%s', (_name, over, expected) => {
    expect(hasRecordedSignedInAccess(manifest(over))).toBe(expected);
  });

  it('spans people and Roles mapped many-to-one as a lowest and highest value', () => {
    const merged = actor(HANAKO, [STAFF], ['hanako', 'hanako2']);
    const universe = universeOf([merged], {
      roles: [
        { roleId: STAFF, sourceRefs: [roleRef('staff'), roleRef('interns')] },
        { roleId: STEWARDS, sourceRefs: [] },
      ],
    });
    const page = pageOf(record({ roles: { staff: 'edit', interns: 'read' }, people: { hanako: 'none', hanako2: 'manage' } }));
    const out = computeExpectedAccess(universe, page);
    const at = (id: string) => out.descriptors.findIndex((d) => d.kind !== 'baseline' && (d.kind === 'role' ? d.roleId : d.userId) === id);
    expect(out.sources[0].values[at(STAFF)]).toEqual({ lo: 'read', hi: 'edit' });
    expect(out.sources[0].values[at(HANAKO)]).toEqual({ lo: 'none', hi: 'manage' });
  });

  it('returns source values even while a decision is missing, with refs in byte order', () => {
    const sourceless = actor(OUTSIDER, [STAFF, HR]);
    const universe = universeOf([sourceless]);
    const out = computeExpectedAccess(universe, pageOf(record({ everyone: null, roles: { staff: 'edit', hr: 'read' } })));
    expect(out.values).toBeNull();
    expect(out.descriptors[0]).toEqual({ kind: 'baseline' });
    const at = out.descriptors.findIndex((d) => d.kind === 'actor' && d.userId === OUTSIDER);
    expect(out.sources[0].outcomes[at]).toEqual([
      { ref: null, level: null },
      { ref: roleRef('hr'), level: 'read' },
      { ref: roleRef('staff'), level: 'edit' },
    ]);
  });
});

describe('AC-2: page decisions', () => {
  const universe = universeOf([actor(HANAKO, [STAFF], ['hanako'])], {}, { hanako: ['staff'] });
  const complete = record({ roles: { staff: 'read' } });
  const open = record({ anonymous: 'read', roles: { staff: 'read' } });
  const missingOf = (page: PageAccessSource) => computeExpectedAccess(universe, page).missing.map((entry) => [entry.kind, entry.reason]);
  const decided = (access: SourceAccess, decisions: ExpandedPageDecisions, over: Partial<PageAccessSource> = {}) => pageOf(access, { decisions, ...over });
  const readers: ReaderSet = { roles: [{ id: STAFF, level: 'read' }] };

  it.each([
    ['absent', NO_ACCESS],
    ['partial', record({ coverage: 'partial', roles: { staff: 'read' } })],
    ['absent coverage', record({ coverage: 'absent' })],
  ])('needs a decision for an %s record', (_name, access) => {
    expect(missingOf(pageOf(access))).toEqual([['unknownPages', 'unknown']]);
  });

  it('needs a decision for a complete record with a permission loss, and use-recorded-access settles it', () => {
    expect(missingOf(pageOf(complete, { permissionLoss: true }))).toEqual([['unknownPages', 'unknown']]);
    const page = decided(complete, { unknownPages: { choice: 'use-recorded-access', from: 'default' } }, { permissionLoss: true });
    expect(computeExpectedAccess(universe, page).applied).toEqual([{ kind: 'unknownPages', choice: 'use-recorded-access', subjects: [PAGE] }]);
  });

  it('asks for public pages when anonymous or a link claimant can read, and not when they are null', () => {
    expect(missingOf(pageOf(open))).toEqual([['publicPages', 'unknown']]);
    expect(missingOf(pageOf(record({ linkClaimant: 'read' })))).toEqual([['publicPages', 'unknown']]);
    expect(missingOf(pageOf(record({ coverage: 'partial', anonymous: null, linkClaimant: null })))).toEqual([['unknownPages', 'unknown']]);
  });

  it('replaces the page with the ReaderSet of a public page', () => {
    const page = decided(open, { publicPages: readers });
    const out = computeExpectedAccess(universe, page);
    expect(out.replaced).toBe(true);
    expect(expectedLevels(universe, page)).toMatchObject({ baseline: exactly('none'), [HANAKO]: exactly('read') });
  });

  it('requires matching ReaderSets when both decisions are needed, ignoring order', () => {
    const both = record({ coverage: 'partial', anonymous: 'read', linkClaimant: null });
    const ordered: ReaderSet = {
      everyone: 'read',
      roles: [
        { id: STAFF, level: 'edit' },
        { id: HR, level: 'read' },
      ],
    };
    const reversed: ReaderSet = { everyone: 'read', roles: [...(ordered.roles as NonNullable<ReaderSet['roles']>)].reverse() };
    const same = decided(both, { unknownPages: { choice: ordered, from: 'default' }, publicPages: reversed });
    expect(missingOf(same)).toEqual([]);
    const differing = decided(both, { unknownPages: { choice: ordered, from: 'default' }, publicPages: readers });
    expect(missingOf(differing)).toEqual([
      ['unknownPages', 'conflicting'],
      ['publicPages', 'conflicting'],
    ]);
    expect(missingOf(pageOf(both))).toEqual([
      ['unknownPages', 'unknown'],
      ['publicPages', 'unknown'],
    ]);
  });

  it.each([
    ['a public page with a partial record', record({ coverage: 'partial', anonymous: 'read', roles: { staff: 'read' } })],
    ['an unusable record', record({ coverage: 'partial', everyone: null })],
  ])('refuses use-recorded-access for %s as unknown', (_name, access) => {
    const page = decided(access, { unknownPages: { choice: 'use-recorded-access', from: 'default' }, publicPages: readers });
    expect(missingOf(page)).toEqual([['unknownPages', 'unknown']]);
  });

  it('refuses use-recorded-access for a partial record when the source is not eligible', () => {
    const page = decided(record({ coverage: 'partial' }), { unknownPages: { choice: 'use-recorded-access', from: 'default' } });
    expect(computeExpectedAccess(universeOf([], { recordedAccessEligible: false }), page).missing).toHaveLength(1);
  });

  it('replaces a complete record only when an exception says so', () => {
    const choice: ReaderSet = { everyone: 'manage' };
    expect(computeExpectedAccess(universe, decided(complete, { unknownPages: { choice, from: 'default' } })).replaced).toBe(false);
    expect(computeExpectedAccess(universe, decided(complete, { unknownPages: { choice, from: 'exception' } })).replaced).toBe(true);
    const conflicting = decided(open, { unknownPages: { choice, from: 'exception' }, publicPages: readers });
    expect(missingOf(conflicting)).toEqual([
      ['unknownPages', 'conflicting'],
      ['publicPages', 'conflicting'],
    ]);
  });

  it('gives helper/root nothing and asks nothing, with the steward managing', () => {
    const out = computePageAccess(universe, { page: 'helper/root' });
    expect(out).toMatchObject({ kind: 'resolved', everyone: 'none', roles: [{ roleId: STEWARDS, level: 'manage' }], individuals: [] });
    expect(computeExpectedAccess(universe, { page: 'helper/root' }).values?.every((value) => value.lo === 'none' && value.hi === 'none')).toBe(true);
  });
});

describe('AC-3: attachments and past revisions', () => {
  const hanako = actor(HANAKO, [STAFF], ['hanako']);
  const universe = universeOf([hanako], {}, { hanako: ['staff'] });
  const base = record({ everyone: 'none', roles: { staff: 'read', hr: 'read' } });
  const narrower = record({ everyone: 'none', roles: { staff: 'read', hr: 'none' } });
  const wider = record({ everyone: 'read', roles: { staff: 'read', hr: 'read' } });
  const needs = (page: PageAccessSource, over: AccessUniverse = universe) => computeExpectedAccess(over, page).missing.map((entry) => entry.kind);

  it('follows matching and wider files and asks about narrower and unknown ones', () => {
    expect(needs(pageOf(base, { attachments: [attached('a', base), attached('b', wider)] }))).toEqual([]);
    const page = pageOf(base, {
      attachments: [attached('c', narrower), attached('b', NO_ACCESS), attached('a', base), attached('d', base, true)],
    });
    expect(computeExpectedAccess(universe, page).missing).toEqual([{ kind: 'differentFiles', subjects: [file('b'), file('c'), file('d')], reason: 'unknown' }]);
  });

  it('gives the same result whatever the attachment order, with narrow-page intersecting every restriction', () => {
    const narrow = record({ everyone: 'none', roles: { staff: 'none', hr: 'read' } });
    const files = [attached('c', narrower), attached('b', narrow)];
    const page = (attachments: typeof files) => pageOf(base, { attachments, decisions: { differentFiles: 'narrow-page' } });
    expect(computeExpectedAccess(universe, page(files))).toEqual(computeExpectedAccess(universe, page([...files].reverse())));
    expect(expectedLevels(universe, page(files))).toMatchObject({ [STAFF]: exactly('none'), [HR]: exactly('none'), baseline: exactly('none') });
  });

  it('like-page restricts nothing', () => {
    const page = pageOf(base, { attachments: [attached('a', narrower)], decisions: { differentFiles: 'like-page' } });
    expect(expectedLevels(universe, page)).toMatchObject({ [HR]: exactly('read') });
    expect(computeExpectedAccess(universe, page).applied).toEqual([{ kind: 'differentFiles', choice: 'like-page', subjects: [file('a')] }]);
  });

  it('keeps every past revision when its readers match and asks otherwise, including with no revisions', () => {
    expect(computeExpectedAccess(universe, pageOf(base, { pastRevisions: [revision('r1', base)] })).historyChoice).toBe('all');
    expect(needs(pageOf(base, { pastRevisions: [revision('r1', narrower)] }))).toEqual(['differentHistory']);
    expect(needs(pageOf(base, { pastRevisions: [revision('r1', wider)] }))).toEqual(['differentHistory']);
    expect(needs(pageOf(base, { historyAccess: 'narrower' }))).toEqual(['differentHistory']);
    expect(needs(pageOf(base, { historyDiagnostic: true }))).toEqual(['differentHistory']);
    expect(needs(pageOf(base), universeOf([hanako], { historyAvailable: false }, { hanako: ['staff'] }))).toEqual(['differentHistory']);
    expect(needs(pageOf(base))).toEqual([]);
  });

  it('compares the lowest and the highest value of people mapped many-to-one', () => {
    const merged = universeOf([actor(HANAKO, [], ['hanako', 'hanako2'])]);
    const of = (hanako: Level, hanako2: Level) => record({ people: { hanako, hanako2 } });
    const historyNeeds = (now: SourceAccess, then: SourceAccess) => needs(pageOf(now, { pastRevisions: [revision('r1', then)] }), merged);
    expect(historyNeeds(of('read', 'read'), of('none', 'read'))).toEqual(['differentHistory']);
    expect(historyNeeds(of('none', 'read'), of('none', 'none'))).toEqual(['differentHistory']);
    expect(historyNeeds(of('none', 'read'), of('read', 'none'))).toEqual([]);
  });

  it('current-only drops history from the comparison and narrow-page reads a partial revision as nobody', () => {
    const partial = record({ coverage: 'partial', roles: { staff: 'read', hr: 'read' } });
    const page = (choice: 'current-only' | 'like-page' | 'narrow-page') =>
      pageOf(base, { pastRevisions: [revision('r1', partial)], decisions: { differentHistory: choice } });
    expect(computeExpectedAccess(universe, page('current-only')).historyChoice).toBe('current-only');
    expect(expectedLevels(universe, page('current-only'))).toMatchObject({ [HANAKO]: exactly('read') });
    expect(expectedLevels(universe, page('like-page'))).toMatchObject({ [HANAKO]: exactly('read') });
    expect(expectedLevels(universe, page('narrow-page'))).toMatchObject({ [HANAKO]: exactly('none'), [STAFF]: exactly('none') });
    expect(expectedLevels(universe, pageOf(base, { historyDiagnostic: true, decisions: { differentHistory: 'narrow-page' } }))).toMatchObject({
      [HANAKO]: exactly('read'),
    });
  });

  it('narrows to what the past revisions of two people with different rights both allow', () => {
    const taro = actor(TARO, [HR], ['taro']);
    const two = universeOf([hanako, taro], {}, { hanako: ['staff'], taro: ['hr'] });
    const page = pageOf(base, {
      pastRevisions: [revision('r1', record({ people: { hanako: 'read', taro: 'none' }, roles: { staff: 'read', hr: 'none' } }))],
      decisions: { differentHistory: 'narrow-page' },
    });
    expect(expectedLevels(two, page)).toMatchObject({ [HANAKO]: exactly('read'), [TARO]: exactly('none') });
  });

  it('reads a person only the page names as unable to read a narrow-page file', () => {
    const solo = universeOf([actor(HANAKO, [], ['hanako'])]);
    const page = pageOf(record({ people: { hanako: 'read' } }), {
      attachments: [attached('a', record({ everyone: 'read' }))],
      decisions: { differentFiles: 'narrow-page' },
    });
    expect(expectedLevels(solo, page)).toMatchObject({ [HANAKO]: exactly('none') });
  });
});

describe('AC-4: translation and proof', () => {
  const levels: Level[] = ['none', 'read', 'comment', 'edit', 'manage'];

  it.each(levels.flatMap((everyone) => levels.map((staff) => [everyone, staff] as const)))('everyone %s, staff %s', (everyone, staff) => {
    const universe = universeOf([actor(HANAKO, [STAFF], ['hanako']), actor(TARO, [STAFF, HR], ['taro'])], {}, { hanako: ['staff'] });
    const page = pageOf(record({ everyone, roles: { staff, hr: staff }, people: { taro: staff } }));
    const computation = computePageAccess(universe, page);
    // A Role below everyone cannot be expressed by a binding set.
    if (computation.kind === 'unresolved') {
      expect(['none', 'read', 'comment', 'edit', 'manage'].indexOf(staff)).toBeLessThan(levels.indexOf(everyone));
      return;
    }
    expect(userLevel(universe, page, HANAKO)).toBe(staff);
    expect(userLevel(universe, page, ADMIN)).toBe('manage');
  });

  it('takes the maximum of several Roles and overrides it with an individual none', () => {
    const universe = universeOf([actor(HANAKO, [STAFF, HR], ['hanako']), actor(TARO, [STAFF], ['taro'])], {}, { hanako: ['staff', 'hr'], taro: ['staff'] });
    const page = pageOf(record({ roles: { staff: 'read', hr: 'edit' }, people: { hanako: 'edit', taro: 'none' }, bound: { taro: 'none' } }));
    expect(userLevel(universe, page, HANAKO)).toBe('edit');
    expect(userLevel(universe, page, TARO)).toBe('none');
  });

  it('refuses candidate bindings that do not reproduce the expected levels', () => {
    const universe = universeOf([actor(HANAKO, [STAFF], ['hanako'])], {}, { hanako: ['staff'] });
    const page = pageOf(record({ roles: { staff: 'read' } }));
    const computation = resolved(universe, page);
    const tampered = [
      { ...computation, everyone: 'read' as const },
      { ...computation, roles: computation.roles.map((role) => ({ ...role, level: 'edit' as PositiveLevel })) },
      { ...computation, individuals: [{ userId: HANAKO, level: 'manage' as const }] },
    ];
    for (const candidate of tampered) expect(prove(universe, page, candidate).kind).toBe('mismatch');
  });

  it('refuses an access the source does not explain even when levels agree', () => {
    const universe = universeOf([actor(HANAKO, [STAFF], ['hanako'])], {}, { hanako: ['staff'] });
    const page = pageOf(record({ roles: { staff: 'read' } }), {
      attachments: [attached('a', record({ roles: { staff: 'none' } }))],
      decisions: { differentFiles: 'narrow-page' },
    });
    const computation = resolved(universe, page);
    // The steward keeps manage, so that the level comparison passes and only the missing explanation rejects the forgery.
    const forged: Resolved = { ...computation, levels: computation.levels.map((level) => (level === 'manage' ? level : 'read')), everyone: 'read' };
    expect(prove(universe, page, forged).kind).toBe('mismatch');
  });
});

// ---------------------------------------------------------------------------------------------
// AC-5: exhaustive check against a judge written from the source values alone
// ---------------------------------------------------------------------------------------------

/** A principal in a source record: listed at a level, only bound (its value is missing), or not mentioned. */
type Entry = Level | 'bound' | undefined;
type SourceRecord = {
  everyone: Level | null;
  staff: Entry;
  hr: Entry;
  direct: Entry;
  /** The direct entry is also an individual binding. */
  directBound?: boolean;
  coverage?: SourceAccess['coverage'];
  missing?: boolean;
};

function toAccess(source: SourceRecord): SourceAccess {
  if (source.missing) return NO_ACCESS;
  const listed: Listed = {};
  if (source.staff && source.staff !== 'bound') listed.staff = source.staff;
  if (source.hr && source.hr !== 'bound') listed.hr = source.hr;
  const direct = source.direct && source.direct !== 'bound' ? source.direct : undefined;
  return record({
    coverage: source.coverage,
    everyone: source.everyone,
    roles: listed,
    people: direct ? { hanako: direct } : {},
    bound: source.direct === 'bound' ? { hanako: 'read' } : direct && source.directBound ? { hanako: direct } : {},
    boundRoles: (['staff', 'hr'] as const).filter((name) => source[name] === 'bound'),
  });
}

const rank = (level: Level) => ['none', 'read', 'comment', 'edit', 'manage'].indexOf(level);

/** What the source let one subject do under `rec`, or `null` when the source does not say. */
function judgeRole(rec: SourceRecord, name: 'staff' | 'hr'): Level | null {
  if (rec.missing) return null;
  if (rec[name] === 'bound') return null;
  return rec[name] === undefined ? rec.everyone : (rec[name] as Level);
}
const mentions = (rec: SourceRecord) => !rec.missing && rec.direct !== undefined;
function judgePerson(rec: SourceRecord, memberOf: ('staff' | 'hr')[], beside?: SourceRecord): Level | null {
  if (rec.missing) return null;
  if (rec.direct === 'bound') return null;
  if (rec.direct !== undefined) return rec.direct;
  if (beside && mentions(beside)) return null;
  const roles = memberOf.filter((name) => rec[name] !== undefined || (beside && !beside.missing && beside[name] !== undefined));
  if (roles.length === 0) return rec.everyone;
  return roles.length === 1 ? judgeRole(rec, roles[0]) : null;
}
const readableBy = (level: Level | null) => level !== null && level !== 'none';

const MEMBERSHIPS: ('staff' | 'hr')[][] = [[], ['staff'], ['hr'], ['staff', 'hr']];
const roleIdOf = { staff: STAFF, hr: HR } as const;

type Subject =
  | { kind: 'baseline' }
  | { kind: 'role'; name: 'staff' | 'hr' }
  | { kind: 'hanako'; steward: boolean; memberOf: ('staff' | 'hr')[] }
  | { kind: 'outsider'; memberOf: ('staff' | 'hr')[] };

function judge(rec: SourceRecord, subject: Subject, beside?: SourceRecord): Level | null {
  switch (subject.kind) {
    case 'baseline':
      return rec.missing ? null : rec.everyone;
    case 'role':
      return judgeRole(rec, subject.name);
    case 'hanako':
      return judgePerson(rec, subject.memberOf, beside);
    case 'outsider': {
      // A wiki user the source does not know holds what its Roles and everyone hold.
      const held = [judge(rec, { kind: 'baseline' }), ...subject.memberOf.map((name) => judgeRole(rec, name))];
      if (held.includes(null)) return null;
      return held.reduce((a, b) => (rank(a as Level) >= rank(b as Level) ? a : b));
    }
  }
}

/**
 * How far a record can be relied on: only a complete one for a past revision, a signed-in one also for a page or a
 * file, and nothing from one that leaves the value of a Role or of the source person open.
 */
function judgeRecord(rec: SourceRecord, memberOf: ('staff' | 'hr')[]): 'complete' | 'signed-in' | 'unknown' {
  if (rec.missing || rec.coverage === 'absent' || rec.everyone === null) return 'unknown';
  if ([rec.staff, rec.hr, rec.direct].includes('bound') || judgePerson(rec, memberOf) === null) return 'unknown';
  return rec.coverage === 'partial' ? 'signed-in' : 'complete';
}

/** What an attachment or a past revision let one subject do, compared with the page unless the page was replaced. */
function judgeNarrower(kind: 'attachment' | 'revision', rec: SourceRecord, subject: Subject, memberOf: ('staff' | 'hr')[], beside?: SourceRecord) {
  const reliance = judgeRecord(rec, memberOf);
  if (reliance === 'unknown' || (kind === 'revision' && reliance !== 'complete')) return null;
  return judge(rec, subject, beside);
}

/** The readers the operator's decisions put in place of the page's record, if they do. */
function judgeReplacement(test: Case): ReaderSet | null {
  const decided = test.decisions?.unknownPages;
  if (!decided || decided.choice === 'use-recorded-access') return null;
  const needed = judgeRecord(test.page, test.world.memberOf) !== 'complete' || test.permissionLoss === true;
  return needed || decided.from === 'exception' ? decided.choice : null;
}

/** The highest level the named readers, or failing them the page's record, give a subject through its Roles. */
function judgeGrantable(test: Case, subject: Subject, readers: ReaderSet | null): Level {
  const names = subject.kind === 'baseline' ? [] : subject.kind === 'role' ? [subject.name] : subject.memberOf;
  const levels: Level[] = readers
    ? [readers.everyone ?? 'none', ...(readers.roles ?? []).filter((role) => names.some((name) => roleIdOf[name] === role.id)).map((role) => role.level)]
    : [test.page.everyone ?? 'none', ...names.map((name) => judgeRole(test.page, name) ?? 'none')];
  return levels.reduce((a, b) => (rank(a) >= rank(b) ? a : b));
}

type World = { memberOf: ('staff' | 'hr')[]; active: boolean; steward: boolean };
function worldOf({ memberOf, active, steward }: World): AccessUniverse {
  const hanako = actor(HANAKO, [...memberOf.map((name) => roleIdOf[name]), ...(steward ? [STEWARDS] : [])], ['hanako'], active);
  const outsider = actor(
    OUTSIDER,
    memberOf.map((name) => roleIdOf[name]),
  );
  return universeOf([hanako, outsider], {}, { hanako: memberOf });
}

/** The same universe with every list it holds in the opposite order. */
function reversedUniverse(universe: AccessUniverse): AccessUniverse {
  return {
    ...universe,
    actors: universe.actors.map((entry) => ({ ...entry, roleIds: [...entry.roleIds].reverse(), sourceRefs: [...entry.sourceRefs].reverse() })).reverse(),
    roles: universe.roles.map((role) => ({ ...role, sourceRefs: [...role.sourceRefs].reverse() })).reverse(),
    sourceRoles: new Map([...universe.sourceRoles].map(([ref, roles]) => [ref, [...roles].reverse()])),
  };
}

function reversedRecord(access: SourceAccess): SourceAccess {
  const { expectedAccess } = access;
  return {
    ...access,
    bindings: [...access.bindings].reverse(),
    expectedAccess: expectedAccess && { ...expectedAccess, principals: [...expectedAccess.principals].reverse() },
  };
}

/** Every subject of a proven page with its level, and the Role ids it holds. */
function subjectsOf(world: World, universe: AccessUniverse, computation: Resolved, bindings: readonly CanonicalPageAccessBinding[]) {
  const { roles } = syntheticOf(computation);
  const level = (userId: string | null, roleIds: string[]) =>
    evaluateBindingLevel({ userId, roleIds: new Set([EVERYONE, ...roleIds]), claimPageIds: new Set() }, bindings, null);
  const user = (userId: string) => {
    const found = universe.actors.find((entry) => entry.userId === userId) as Actor;
    return level(userId, [...found.roleIds, ...roles.filter((role) => role.userIds.includes(userId)).map((role) => role.roleId)]);
  };
  return [
    { subject: { kind: 'baseline' } as Subject, level: level(null, []), steward: false, userId: null as string | null },
    ...(['staff', 'hr'] as const).map((name) => ({
      subject: { kind: 'role', name } as Subject,
      level: level(hex(0), [roleIdOf[name]]),
      steward: false,
      userId: null,
    })),
    {
      subject: { kind: 'hanako', steward: world.steward, memberOf: world.memberOf } as Subject,
      level: user(HANAKO),
      steward: world.steward,
      userId: HANAKO,
    },
    { subject: { kind: 'outsider', memberOf: world.memberOf } as Subject, level: user(OUTSIDER), steward: false, userId: OUTSIDER },
  ];
}

type Case = {
  page: SourceRecord;
  attachment?: SourceRecord;
  revision?: SourceRecord;
  permissionLoss?: boolean;
  decisions?: ExpandedPageDecisions;
  world: World;
};

function inputOf(test: Case): PageAccessSource {
  return pageOf(toAccess(test.page), {
    permissionLoss: test.permissionLoss ?? false,
    attachments: test.attachment ? [attached('a', toAccess(test.attachment))] : [],
    pastRevisions: test.revision ? [revision('r', toAccess(test.revision))] : [],
    decisions: test.decisions ?? {},
  });
}

/** Returns the unexplained accesses of one case, or `null` when it is left to the operator. */
function violationsOf(test: Case): string[] | null {
  const universe = worldOf(test.world);
  const page = inputOf(test);
  const computation = computePageAccess(universe, page);
  if (computation.kind !== 'resolved') return null;
  const proof = prove(universe, page, computation);
  if (proof.kind !== 'proven') return [`not proven: ${proof.kind} ${JSON.stringify(test)}`];

  // Every explanation of a difference from the source comes from the case's inputs, never from the computation.
  const decisions = test.decisions ?? {};
  const decided = Object.keys(decisions).length > 0;
  const readers = judgeReplacement(test);
  const activatable = !test.world.active && !test.world.steward && decisions.cannotExpress === 'allow-when-activated' ? HANAKO : null;
  const activated = new Set(computation.activationIncreases.map((entry) => entry.userId));
  const out: string[] = [];
  const failed = (what: string) => out.push(`${what} ${JSON.stringify(test)}`);
  if (computation.expected.replaced !== (readers !== null)) failed('replaced differs from the decisions');
  if (!decided && (computation.applied.length > 0 || activated.size > 0)) failed('a decision nobody gave was applied');
  if ([...activated].some((userId) => userId !== activatable)) failed('activated someone the decisions do not allow');

  for (const { subject, level, steward, userId } of subjectsOf(test.world, universe, computation, proof.bindings)) {
    const report = (what: string) => failed(`${what} ${subject.kind} ${level}`);
    if (steward) {
      if (level !== 'manage') report('steward lost manage');
      continue;
    }
    if (userId !== null && userId === activatable && activated.has(userId)) {
      // Activation gives what the person's Roles give, and nothing beyond.
      if (rank(level) > rank(judgeGrantable(test, subject, readers))) report('activation above the Roles');
      continue;
    }
    if (readers) {
      if (rank(level) > rank(judgeGrantable(test, subject, readers))) report('above the named readers');
    } else {
      const pageLevel = judge(test.page, subject);
      // Without any decision the level is the source's own, for every subject.
      if (!decided && level !== pageLevel) report(`level differs from ${pageLevel}`);
      // A decision that does not replace the page may only lower a level.
      if (level !== 'none' && (pageLevel === null || rank(level) > rank(pageLevel))) report(`page increase over ${pageLevel}`);
    }
    if (!readableBy(level)) continue;
    const beside = readers ? undefined : test.page;
    const unreadable = (kind: 'attachment' | 'revision', rec: SourceRecord) => !readableBy(judgeNarrower(kind, rec, subject, test.world.memberOf, beside));
    if (test.attachment && decisions.differentFiles !== 'like-page' && unreadable('attachment', test.attachment)) report('attachment increase');
    // Under `current-only` a revision is still shown when it did not differ from the page, and then has to agree.
    const historyShown =
      decisions.differentHistory !== 'like-page' && (decisions.differentHistory !== 'current-only' || computation.expected.historyChoice === 'all');
    if (test.revision && historyShown && unreadable('revision', test.revision)) report('history increase');
  }
  return out;
}

const WORLDS: World[] = MEMBERSHIPS.flatMap((memberOf) => [true, false].flatMap((active) => [true, false].map((steward) => ({ memberOf, active, steward }))));

function run(cases: Iterable<Case>) {
  const violations: string[] = [];
  let resolvedCount = 0;
  for (const test of cases) {
    const out = violationsOf(test);
    if (out === null) continue;
    resolvedCount++;
    violations.push(...out);
    if (violations.length > 5) break;
  }
  return { violations: violations.slice(0, 5), resolvedCount };
}

const DIRECTS: Pick<SourceRecord, 'direct' | 'directBound'>[] = [
  { direct: undefined },
  { direct: 'none' },
  { direct: 'none', directBound: true },
  { direct: 'read' },
  { direct: 'edit', directBound: true },
  { direct: 'bound' },
];

function* pageCases(): Generator<Case> {
  for (const everyone of ['none', 'read'] as const)
    for (const staff of ['none', 'read', 'edit'] as const)
      for (const hr of ['none', 'read', 'edit'] as const)
        for (const direct of DIRECTS) for (const world of WORLDS) yield { page: { everyone, staff, hr, ...direct }, world };
}

/** Records that leave something unsaid. */
const UNKNOWNS: SourceRecord[] = [
  { everyone: null, staff: 'read', hr: 'read', direct: undefined },
  { everyone: 'read', staff: 'read', hr: undefined, direct: undefined, missing: true },
  { everyone: 'read', staff: 'read', hr: undefined, direct: undefined, coverage: 'partial' },
  { everyone: 'read', staff: 'read', hr: 'read', direct: 'read', coverage: 'partial' },
  { everyone: 'read', staff: 'read', hr: undefined, direct: undefined, coverage: 'absent' },
  { everyone: 'read', staff: 'bound', hr: 'read', direct: undefined },
  { everyone: 'read', staff: undefined, hr: undefined, direct: 'bound' },
];

const SMALL: SourceRecord[] = (['none', 'read'] as const).flatMap((everyone) =>
  ([undefined, 'none', 'read'] as const).flatMap((staff) =>
    (['none', 'read'] as const).flatMap((hr) => ([undefined, 'none', 'read'] as const).map((direct) => ({ everyone, staff, hr, direct }))),
  ),
);
const SMALL_WORLDS = WORLDS.filter((world) => !world.steward);
const PAGES: SourceRecord[] = [
  { everyone: 'none', staff: 'read', hr: 'none', direct: undefined },
  { everyone: 'none', staff: 'read', hr: 'read', direct: undefined },
  { everyone: 'read', staff: 'read', hr: 'read', direct: undefined },
  { everyone: 'none', staff: 'read', hr: 'none', direct: 'read' },
  { everyone: 'none', staff: 'read', hr: 'none', direct: 'none', directBound: true },
];

function* narrowerCases(part: 'attachment' | 'revision'): Generator<Case> {
  for (const page of PAGES) for (const other of [...SMALL, ...UNKNOWNS]) for (const world of SMALL_WORLDS) yield { page, [part]: other, world };
}

const READERS: ReaderSet[] = [{}, { everyone: 'read' }, { roles: [{ id: STAFF, level: 'read' }] }];

function* decisionCases(): Generator<Case> {
  const unknownChoices: ExpandedPageDecisions['unknownPages'][] = [
    ...READERS.map((choice) => ({ choice, from: 'default' as const })),
    { choice: 'use-recorded-access', from: 'default' },
  ];
  const others = [...UNKNOWNS, PAGES[1], SMALL[3]];
  for (const page of [...PAGES, ...UNKNOWNS])
    for (const other of others)
      for (const world of SMALL_WORLDS.filter((entry) => entry.memberOf.length === 1 || entry.memberOf.length === 2))
        for (const unknownPages of unknownChoices)
          for (const [differentFiles, differentHistory] of [
            ['like-page', 'like-page'],
            ['narrow-page', 'narrow-page'],
            ['narrow-page', 'current-only'],
          ] as const) {
            const decisions: ExpandedPageDecisions = {
              unknownPages,
              differentFiles,
              differentHistory,
              cannotExpress: world.active ? 'narrow-page' : 'allow-when-activated',
            };
            yield { page, attachment: other, revision: other, decisions, world };
            yield { page, attachment: other, revision: other, decisions: { ...decisions, cannotExpress: 'narrow-page' }, world };
          }
}

describe('AC-5: exhaustive comparison with a judge written from the source values', () => {
  it('never lets a subject read what the source did not, and agrees on every level', () => {
    const { violations, resolvedCount } = run(pageCases());
    expect(violations).toEqual([]);
    expect(resolvedCount).toBeGreaterThan(500);
  });

  it.each(['attachment', 'revision'] as const)('holds with narrower, wider and unknown %s records', (part) => {
    const { violations, resolvedCount } = run(narrowerCases(part));
    expect(violations).toEqual([]);
    // Without a decision a past revision only resolves when its readers match the page's.
    expect(resolvedCount).toBeGreaterThan(part === 'attachment' ? 100 : 30);
  });

  it('adds access only through the listed explanations when decisions are given', () => {
    const { violations, resolvedCount } = run(decisionCases());
    expect(violations).toEqual([]);
    expect(resolvedCount).toBeGreaterThan(500);
  });

  it('leaves unknown records to the operator when nothing is decided', () => {
    for (const page of UNKNOWNS) for (const world of SMALL_WORLDS) expect(violationsOf({ page, world })).toBeNull();
    for (const world of SMALL_WORLDS) {
      expect(violationsOf({ page: PAGES[1], permissionLoss: true, world })).toBeNull();
    }
  });

  it('gives the same computation and proof whatever order the inputs come in', () => {
    const attachments = [attached('b', toAccess(PAGES[0])), attached('a', toAccess(PAGES[3]))];
    const revisions = [revision('r2', toAccess(PAGES[0])), revision('r1', toAccess(PAGES[1]))];
    // An actor two source people map to, so that there are source refs to reorder.
    const merged = actor(TARO, [STAFF, HR], ['taro', 'jiro']);
    for (const world of WORLDS) {
      const base = worldOf(world);
      const universe = { ...base, actors: [...base.actors, merged] };
      const reordered = reversedUniverse(universe);
      for (const page of [...PAGES, ...UNKNOWNS]) {
        const decisions: ExpandedPageDecisions = {
          unknownPages: { choice: { roles: [{ id: STAFF, level: 'read' }] }, from: 'default' },
          differentFiles: 'narrow-page',
          differentHistory: 'narrow-page',
          cannotExpress: 'narrow-page',
        };
        const input = pageOf(toAccess(page), { attachments, pastRevisions: revisions, decisions });
        const shuffled = pageOf(reversedRecord(toAccess(page)), {
          attachments: attachments.map((entry) => ({ ...entry, access: reversedRecord(entry.access) })).reverse(),
          pastRevisions: revisions.map((entry) => ({ ...entry, access: reversedRecord(entry.access) })).reverse(),
          decisions,
        });
        const first = computePageAccess(universe, input);
        expect(computePageAccess(reordered, shuffled)).toEqual(first);
        if (first.kind === 'resolved') expect(prove(reordered, shuffled)).toEqual(prove(universe, input));
      }
    }
  });
});

describe('AC-6: what bindings cannot express', () => {
  const suspended = (roles: string[] = [STAFF]) => actor(HANAKO, roles, ['hanako'], false);
  const worldFor = (entry: Actor, memberOf: string[] = ['staff']) => universeOf([entry], {}, { hanako: memberOf });
  const page = (access: RecordSpec, decisions: ExpandedPageDecisions = {}, over: Partial<PageAccessSource> = {}) =>
    pageOf(record(access), { decisions, ...over });

  it('leaves a suspended person lower than their Roles undecided until a choice is given', () => {
    const universe = worldFor(suspended());
    const source: RecordSpec = { roles: { staff: 'edit' }, people: { hanako: 'none' }, bound: { hanako: 'none' } };
    const out = unresolved(universe, page(source));
    expect(out.problems).toEqual([
      { reason: 'suspended-exceeds', descriptor: { kind: 'actor', userId: HANAKO }, source: [{ ref: person('hanako'), level: 'none' }], candidate: 'edit' },
    ]);
    expect(out.missing).toEqual([{ kind: 'cannotExpress', subjects: [PAGE], reason: 'unknown' }]);
    const activated = resolved(universe, page(source, { cannotExpress: 'allow-when-activated' }));
    expect(activated.activationIncreases).toEqual([{ userId: HANAKO, before: 'none', after: 'edit' }]);
    expect(activated.individuals).toEqual([]);
    expect(activated.synthetic).toEqual([]);
    expect(userLevel(universe, page(source, { cannotExpress: 'allow-when-activated' }), HANAKO)).toBe('edit');
  });

  it('does not allow activation when another reason is mixed in', () => {
    const universe = universeOf([suspended(), actor(TARO, [HR], ['taro'])], {}, { hanako: ['staff'], taro: ['hr'] });
    const source: RecordSpec = { everyone: 'read', roles: { staff: 'edit', hr: 'none' }, people: { hanako: 'read' } };
    const out = unresolved(universe, page(source, { cannotExpress: 'allow-when-activated' }));
    expect(new Set(out.problems.map((problem) => problem.reason))).toEqual(new Set(['suspended-exceeds', 'role-below-everyone']));
  });

  it('narrows a Role below everyone and everyone with it, never above the source lowest value', () => {
    const universe = universeOf([actor(HANAKO, [HR], ['hanako']), actor(TARO, [], ['taro'])], {}, { hanako: ['hr'] });
    const source: RecordSpec = { everyone: 'read', roles: { staff: 'read', hr: 'none' }, people: { taro: 'read' } };
    expect(unresolved(universe, page(source)).problems.map((problem) => problem.reason)).toContain('role-below-everyone');
    const narrowed = resolved(universe, page(source, { cannotExpress: 'narrow-page' }));
    expect(narrowed).toMatchObject({ narrowed: true, everyone: 'none', applied: [{ kind: 'cannotExpress', choice: 'narrow-page' }] });
    expect(userLevel(universe, page(source, { cannotExpress: 'narrow-page' }), HANAKO)).toBe('none');
    expect(userLevel(universe, page(source, { cannotExpress: 'narrow-page' }), TARO)).toBe('read');
  });

  it('lowers a suspended person with an attachment restriction and reports the increase it would bring', () => {
    const universe = worldFor(suspended());
    const input = page(
      { roles: { staff: 'edit' } },
      { differentFiles: 'narrow-page', cannotExpress: 'allow-when-activated' },
      {
        attachments: [attached('a', record({ roles: { staff: 'edit' }, people: { hanako: 'none' } }))],
      },
    );
    expect(resolved(universe, input).activationIncreases).toEqual([{ userId: HANAKO, before: 'none', after: 'edit' }]);
  });

  it('conflicts for people mapped many-to-one with different values and narrows to the lowest', () => {
    const merged = actor(HANAKO, [], ['hanako', 'hanako2']);
    const universe = universeOf([merged]);
    const source: RecordSpec = { people: { hanako: 'edit', hanako2: 'read' } };
    expect(unresolved(universe, page(source)).problems.map((problem) => problem.reason)).toEqual(['conflicting-source']);
    expect(userLevel(universe, page(source, { cannotExpress: 'narrow-page' }), HANAKO)).toBe('read');
  });

  it('leaves a suspended person below their source value without individual permission to a synthetic Role', () => {
    const universe = worldFor(suspended([]), []);
    const source: RecordSpec = { people: { hanako: 'read' } };
    expect(resolved(universe, page(source)).synthetic).toHaveLength(1);
  });
});

describe('AC-7: individual bindings and synthetic Roles', () => {
  const one = (id: number, ref: string, roles: string[] = [], active = false) => actor(hex(0x1000 + id), roles, [ref], active);
  const byName = (names: string[]) => names.map((name, i) => one(i, name));
  const listed = (names: string[], level: Level) => Object.fromEntries(names.map((name) => [name, level])) as Listed;

  it('creates none for suspended people their Roles already give the expected level', () => {
    const names = Array.from({ length: 300 }, (_, i) => `p${i}`);
    const universe = universeOf(
      names.map((name, i) => one(i, name, [STAFF])),
      {},
      Object.fromEntries(names.map((name) => [name, ['staff']])),
    );
    const out = resolved(universe, pageOf(record({ roles: { staff: 'read' } })));
    expect(out.synthetic).toEqual([]);
    expect(out.individuals).toEqual([]);
  });

  it('gathers a suspended person with an individual binding equal to everyone', () => {
    const universe = universeOf(byName(['a']));
    const out = resolved(universe, pageOf(record({ everyone: 'read', people: { a: 'read' }, bound: { a: 'read' } })));
    expect(out.synthetic).toMatchObject([{ level: 'read', people: [person('a')] }]);
  });

  it('gives the same people the same ref across levels and pages and in any actor order', () => {
    const names = ['b', 'a'];
    const actors = byName(names);
    const universe = universeOf(actors);
    const reversed = universeOf([...actors].reverse());
    const read = resolved(universe, pageOf(record({ people: listed(names, 'read') })));
    const edit = resolved(reversed, pageOf(record({ people: listed(names, 'edit') }), { page: 'page/p2' as BundleRef<'page'> }));
    expect(read.synthetic[0].ref).toBe(edit.synthetic[0].ref);
    expect(read.synthetic[0].people).toEqual([person('a'), person('b')]);
    // SHA-256 of `["individual-access",["person/a","person/b"]]`: accepted plans refer to the Role by it.
    expect(read.synthetic[0].ref).toBe('helper/role/4d51f9ef02ec9c6134298f319b4e16a6449b092a6537e8fbc7020248abe97272');
    expect(read.synthetic[0].name).toBe('People with individual access #4d51f9ef');
    const other = resolved(universe, pageOf(record({ people: { a: 'read' } })));
    expect(other.synthetic[0].ref).not.toBe(read.synthetic[0].ref);
    expect(collectSyntheticAccessRoles([read, edit, other])).toHaveLength(2);
    expect(collectSyntheticAccessRoles([read, edit, other])).toEqual(collectSyntheticAccessRoles([other, edit, read]));
  });

  it('gives a steward neither an individual binding nor a synthetic Role', () => {
    for (const active of [true, false]) {
      const universe = universeOf([actor(HANAKO, [STEWARDS], ['hanako'], active)]);
      const page = pageOf(record({ people: { hanako: 'read' }, bound: { hanako: 'read' } }));
      const out = resolved(universe, page);
      expect(out.synthetic).toEqual([]);
      expect(out.individuals).toEqual([]);
      expect(userLevel(universe, page, HANAKO)).toBe('manage');
    }
  });

  it('writes an exact none for an active person the Roles would raise', () => {
    const universe = universeOf([actor(HANAKO, [STAFF], ['hanako'])], {}, { hanako: ['staff'] });
    const out = resolved(universe, pageOf(record({ roles: { staff: 'read' }, people: { hanako: 'none' } })));
    expect(out.individuals).toEqual([{ userId: HANAKO, level: 'none' }]);
  });
});

describe('AC-8: canonical bindings, the limit and the steward', () => {
  it('omits a Role grant equal to everyone, keeps the steward and reports the canonical digest', () => {
    const universe = universeOf([]);
    const out = proven(universe, pageOf(record({ everyone: 'read', roles: { staff: 'read', hr: 'edit' } })));
    expect(out.bindings.map((binding) => [binding.principalId, binding.level])).toEqual(
      [
        [HR, 'edit'],
        [EVERYONE, 'read'],
        [STEWARDS, 'manage'],
      ].sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    expect(out.bindingDigest).toBe(canonicalizeBindings(out.bindings).digest);
  });

  it.each([
    [254, 'proven'],
    [255, 'binding-limit'],
  ])('allows 256 bindings and refuses 257 (%i individuals)', (count, kind) => {
    const names = Array.from({ length: count }, (_, i) => `p${i}`);
    const universe = universeOf(names.map((name, i) => actor(hex(0x2000 + i), [], [name])));
    const page = pageOf(record({ everyone: 'read', people: Object.fromEntries(names.map((name) => [name, 'edit'])) as Listed }));
    const out = prove(universe, page);
    expect(out.kind).toBe(kind);
    if (out.kind === 'binding-limit') expect(out.observed).toBe(257);
  });

  it.each([
    [ACCESS_WITNESS_CANDIDATE_LIMIT, 'proven'],
    [ACCESS_WITNESS_CANDIDATE_LIMIT + 1, 'steward-unusable'],
  ])('searches the first 1000 candidates for an active steward (active at %i)', (position, kind) => {
    const inactive = Array.from({ length: position - 1 }, (_, i) => hex(0x3000 + i));
    // Candidates are read in byte order, so the only active one sorts after every other.
    const last = hex(0xfffff);
    const universe = universeOf([actor(last, [STEWARDS])], { stewardCandidateUserIds: [...inactive, last] });
    expect(prove(universe, pageOf(record({ everyone: 'read' }))).kind).toBe(kind);
  });

  it('does not count a candidate with an exact binding', () => {
    const universe = universeOf([actor(HANAKO, [], ['hanako'])], { stewardCandidateUserIds: [HANAKO] });
    const page = pageOf(record({ everyone: 'read', people: { hanako: 'edit' } }));
    expect(prove(universe, page).kind).toBe('steward-unusable');
  });

  it('accepts everyone as the steward while an active actor without an exact binding exists', () => {
    const universe = universeOf([], { stewardRoleId: EVERYONE });
    const page = pageOf(record({ everyone: 'read' }));
    const out = proven(universe, page);
    expect(out.bindings).toContainEqual({ principalType: 'role', principalId: EVERYONE, level: 'manage' });
    expect(prove({ ...universe, actors: [] }, page).kind).toBe('steward-unusable');
  });

  it('throws on a synthetic Role without an id', () => {
    const universe = universeOf([actor(HANAKO, [], ['hanako'], false)]);
    const page = pageOf(record({ people: { hanako: 'read' } }));
    const computation = resolved(universe, page);
    expect(() => provePageAccess(universe, page, computation, [], new Map())).toThrow('synthetic Role');
  });
});

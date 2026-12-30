import { type CanonicalPageAccessBinding, canonicalizeBindings, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { type ExpectedStoredAccess, type StoredAccessFacts, verifyStoredAccess } from './access-verification';

const hex = (n: number) => n.toString(16).padStart(24, '0');
const EVERYONE = hex(1);
const STAFF = hex(2);
const USER = hex(3);
const POLICY = hex(4);
const PAGE = hex(5);
const CHILD = hex(6);
const REVISION = hex(7);
const CLAIM = hex(8);

const bindings: CanonicalPageAccessBinding[] = [
  { principalType: 'role', principalId: EVERYONE as LowercaseObjectIdHex, level: 'read' },
  { principalType: 'role', principalId: STAFF as LowercaseObjectIdHex, level: 'edit' },
];

const expected: ExpectedStoredAccess = {
  actors: [{ userId: USER, name: 'hanako', status: 2, generation: 3, roleIds: [STAFF, EVERYONE], claimPageIds: [CLAIM, PAGE] }],
  roles: [
    { roleId: EVERYONE, name: 'everyone', stateRevision: null, membership: 'implicit-all', protected: true },
    { roleId: STAFF, name: 'staff', stateRevision: hex(20), membership: 'explicit', protected: false },
  ],
  policies: [{ policyId: POLICY, headRevision: REVISION, anchorPageId: PAGE, bindings }],
  pages: [
    { ref: 'page/a', pageId: PAGE, policyId: POLICY, own: true, anchorPageId: PAGE },
    { ref: 'page/b', pageId: CHILD, policyId: POLICY, own: false, anchorPageId: PAGE },
  ],
  proofs: [
    {
      policyId: POLICY,
      subjects: [
        { userId: null, roleIds: [EVERYONE], level: 'read' },
        { userId: hex(0), roleIds: [EVERYONE, STAFF], level: 'edit' },
        { userId: USER, roleIds: [EVERYONE, STAFF], level: 'edit' },
      ],
    },
  ],
};

type Facts = StoredAccessFacts;
const readBack = (): Facts => ({
  actors: [{ userId: USER, name: 'renamed', status: 2, generation: 3, roleIds: [EVERYONE, STAFF], claimPageIds: [PAGE, CLAIM] }],
  roles: expected.roles.map((role) => ({ ...role, name: 'renamed', stateRevision: hex(99) })),
  policies: [{ policyId: POLICY, headRevision: REVISION, authorizationEpoch: 1, anchorPageId: PAGE, digest: canonicalizeBindings(bindings).digest, bindings }],
  pages: expected.pages.map((page) => ({ ...page })),
});

const mismatchesOf = (change: (facts: Facts) => Facts, against: ExpectedStoredAccess = expected) => {
  const out = verifyStoredAccess(against, change(readBack()));
  return out.kind === 'changed' ? out.mismatches.map(({ kind, field }) => `${kind}:${field}`) : [];
};

const onActor = (over: object) => (facts: Facts) => ({ ...facts, actors: [{ ...facts.actors[0], ...over }] });
const onPolicy = (over: object) => (facts: Facts) => ({ ...facts, policies: [{ ...facts.policies[0], ...over }] });
const onPage = (index: number, over: object) => (facts: Facts) => ({
  ...facts,
  pages: facts.pages.map((page, i) => (i === index ? { ...page, ...over } : page)),
});

describe('AC-10: verifyStoredAccess', () => {
  it('matches a read back that differs only in names, state revisions and set order', () => {
    expect(verifyStoredAccess(expected, readBack())).toEqual({ kind: 'matches' });
  });

  it.each([0, 2, 1.5])('reports authorization epoch %s', (authorizationEpoch) => {
    expect(mismatchesOf(onPolicy({ authorizationEpoch }))).toEqual(['policy:authorizationEpoch']);
  });

  it.each([
    ['head', onPolicy({ headRevision: hex(30) }), ['policy:headRevision']],
    ['anchor', onPolicy({ anchorPageId: CHILD }), ['policy:anchorPageId']],
    ['stored digest', onPolicy({ digest: 'f'.repeat(64) }), ['policy:digest']],
    ['generation', onActor({ generation: 4 }), ['actor:generation']],
    ['status', onActor({ status: 3 }), ['actor:status']],
    ['claim', onActor({ claimPageIds: [PAGE] }), ['actor:claimPageIds']],
    ['page policy', onPage(1, { policyId: hex(31) }), ['page:policyId']],
    ['pointer', onPage(1, { anchorPageId: CHILD }), ['page:anchorPageId']],
    ['own', onPage(0, { own: false }), ['page:own']],
    ['own with another anchor', onPage(0, { anchorPageId: CHILD }), ['page:anchorPageId']],
  ])('reports one changed %s', (_name, change, fields) => {
    expect(mismatchesOf(change)).toEqual(fields);
  });

  it('reports bindings that no longer match, with the level they change', () => {
    const lowered: CanonicalPageAccessBinding[] = [bindings[0], { ...bindings[1], level: 'read' } as CanonicalPageAccessBinding];
    const out = mismatchesOf(onPolicy({ bindings: lowered, digest: canonicalizeBindings(lowered).digest }));
    expect(out).toEqual(['policy:bindings', `level:${USER}`, `level:roles:${EVERYONE},${STAFF}`]);
  });

  it('reports a membership lost through the levels of the stored actor', () => {
    expect(mismatchesOf(onActor({ roleIds: [EVERYONE] }))).toEqual(['actor:roleIds', `level:${USER}`]);
  });

  it('reports a proof whose level differs', () => {
    const wrong: ExpectedStoredAccess = {
      ...expected,
      proofs: [{ policyId: POLICY, subjects: [{ userId: null, roleIds: [EVERYONE], level: 'edit' }] }],
    };
    expect(mismatchesOf((facts) => facts, wrong)).toEqual([`level:roles:${EVERYONE}`]);
  });

  it.each([
    ['a missing Role', (facts: Facts) => ({ ...facts, roles: facts.roles.slice(0, 1) }), 'role:missing'],
    ['an extra Role', (facts: Facts) => ({ ...facts, roles: [...facts.roles, { ...facts.roles[1], roleId: hex(40) }] }), 'role:unexpected'],
    ['a duplicated Role', (facts: Facts) => ({ ...facts, roles: [...facts.roles, facts.roles[1]] }), 'role:duplicate'],
    ['a changed Role membership', (facts: Facts) => ({ ...facts, roles: [facts.roles[0], { ...facts.roles[1], protected: true }] }), 'role:protected'],
    ['a missing actor', (facts: Facts) => ({ ...facts, actors: [] }), 'actor:missing'],
    ['a missing page', (facts: Facts) => ({ ...facts, pages: facts.pages.slice(0, 1) }), 'page:missing'],
    ['an extra policy', (facts: Facts) => ({ ...facts, policies: [...facts.policies, { ...facts.policies[0], policyId: hex(41) }] }), 'policy:unexpected'],
  ])('reports %s', (_name, change, mismatch) => {
    expect(mismatchesOf(change)).toContain(mismatch);
  });
});

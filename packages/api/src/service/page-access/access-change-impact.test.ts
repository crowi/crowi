import type { Types } from 'mongoose';
import type { CanonicalPageAccessBinding, LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { AuthorizationReadBudgetExceededError } from 'src/models/authorization-model-support';
import * as stateModule from 'src/models/user-authorization-state';
import {
  binding as fixtureBinding,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import * as anchorResolverModule from './anchor-resolver';
import * as captureModule from './access-change-capture';
import {
  type AccessChangeEvaluation,
  type AccessChangeEvidence,
  type AccessChangeIntent,
  acquireImpactEvaluationSlot,
  assessAccessChangeManagerGuard,
  authorizeStructuralFromEvidence,
  compareAccessChangeEvidence,
  computeAccessChangeEvaluation,
  computeNonAdminExpandsContracts,
  type EvidencePolicy,
  type EvidenceUser,
  evaluateAccessChangeImpact,
  evidenceStabilityKey,
  linkShareChange,
  linkShareExplanation,
  linkShareOf,
  overrideLoosenedUnderLink,
  prepareAccessChangeIntent,
  validateBindingsAgainstEvidence,
  WITNESS_AFTER,
  WITNESS_BEFORE,
  evaluateAccessChangeImpactInSlot,
  withImpactEvaluationSlot,
} from './access-change-impact';
import * as bindingsModule from './policy-bindings';

const id = (c: string) => c.repeat(24) as LowercaseObjectIdHex;
const ALICE = id('a');
const BOB = id('b');
const CAROL = id('c');
const DAVE = id('d');
const EVE = id('e');
const ROLE = id('1');
const EVERYONE = id('2');
const PAGE = id('3');
const POLICY = id('4');
const PARENT = id('5');

type B = CanonicalPageAccessBinding;
const user = (who: string, level: B['level']): B => ({ principalType: 'user', principalId: who as LowercaseObjectIdHex, level });
const role = (who: string, level: Exclude<B['level'], 'none'>): B => ({ principalType: 'role', principalId: who as LowercaseObjectIdHex, level }) as B;
const link = (level: 'read' | 'comment' | 'edit'): B => ({ principalType: 'linkClaimant', principalId: '*', level });

const policy = (policyId: string, bindings: B[] | null, over: Partial<EvidencePolicy> = {}): EvidencePolicy => ({
  policyId,
  headRevision: id('9'),
  epoch: 1,
  anchorPageId: null,
  anchorPath: null,
  bindings,
  ...over,
});
const person = (userId: string, over: Partial<EvidenceUser> = {}): EvidenceUser => ({ userId, generation: 0, roleIds: [], claimPageIds: [], ...over });

const baseEvidence = (over: Partial<AccessChangeEvidence> = {}): AccessChangeEvidence => ({
  witnessRule: 'exact-user',
  proposerId: ALICE,
  authority: { mode: 'model', version: 1 },
  everyone: {
    id: EVERYONE,
    stateRevision: null,
    displayName: 'everyone',
    description: null,
    color: null,
    order: 0,
    normalizedName: 'everyone',
    protected: true,
    implicitAll: true,
  },
  roles: [
    { id: ROLE, stateRevision: null, displayName: 'R', description: null, color: null, order: 0, normalizedName: 'r', protected: false, implicitAll: false },
  ],
  activeUserIds: [ALICE, BOB, CAROL, DAVE, EVE],
  proposer: person(ALICE),
  target: null,
  targetRole: null,
  targetUser: null,
  targetRoleOwnership: null,
  policies: [],
  pages: [],
  users: [],
  nestedAnchorCount: 0,
  witnesses: null,
  limit: null,
  scanned: true,
  ...over,
});

/** Evidence for replacing the own policy of PAGE (mode replace) with the bindings carried by the intent. */
const replaceEvidence = (before: B[], users: EvidenceUser[], over: Partial<AccessChangeEvidence> = {}): AccessChangeEvidence =>
  baseEvidence({
    target: {
      pageId: PAGE,
      path: '/p',
      status: 'published',
      creator: ALICE,
      accessGeneration: 1,
      pointer: POLICY,
      transitioning: false,
      mode: 'replace',
      governingPolicyId: POLICY,
      parentPolicyId: null,
      retainedPolicyId: null,
      retainedReferenced: false,
    },
    policies: [policy(POLICY, before)],
    pages: [{ pageId: PAGE, path: '/p', status: 'published', creator: ALICE, accessGeneration: 1, policyId: POLICY, transitioning: false }],
    users,
    ...over,
  });

const replaceIntent = (bindings: B[]): AccessChangeIntent => ({
  kind: 'page-policy.replace',
  pageId: PAGE,
  bindings,
  requested: bindings.map((binding, index) => ({ index, binding })),
});

describe('non-admin expands / contracts (R-5)', () => {
  const run = (before: B[], after: B[], retainedReuse = false) =>
    computeNonAdminExpandsContracts({ before, after, linkShare: linkShareChange(linkShareOf(before), linkShareOf(after)), retainedReuse });

  it.each([
    [
      'none override removed under a Role',
      [role(ROLE, 'edit'), user(BOB, 'none'), user(ALICE, 'manage')],
      [role(ROLE, 'edit'), user(ALICE, 'manage')],
      false,
      { expands: true, contracts: true },
    ],
    [
      'lower override added under a Role',
      [role(ROLE, 'edit'), user(ALICE, 'manage')],
      [role(ROLE, 'edit'), user(ALICE, 'manage'), user(BOB, 'read')],
      false,
      { expands: true, contracts: true },
    ],
    [
      'plain user level raised, no Role or link',
      [user(ALICE, 'manage'), user(BOB, 'read')],
      [user(ALICE, 'manage'), user(BOB, 'edit')],
      false,
      { expands: true, contracts: false },
    ],
    [
      'plain user level lowered, no Role or link',
      [user(ALICE, 'manage'), user(BOB, 'edit')],
      [user(ALICE, 'manage'), user(BOB, 'read')],
      false,
      { expands: false, contracts: true },
    ],
    [
      'inherit onto a parent that drops a none override',
      [role(ROLE, 'read'), user(BOB, 'none'), user(ALICE, 'manage')],
      [role(ROLE, 'read'), user(ALICE, 'manage')],
      false,
      { expands: true, contracts: true },
    ],
    [
      'install adds an override to an everyone policy',
      [role(EVERYONE, 'read'), user(ALICE, 'manage')],
      [role(EVERYONE, 'read'), user(ALICE, 'manage'), user(BOB, 'none')],
      false,
      { expands: true, contracts: true },
    ],
    [
      'none override removed under a link share',
      [user(ALICE, 'manage'), user(BOB, 'none'), link('edit')],
      [user(ALICE, 'manage'), link('edit')],
      false,
      { expands: true, contracts: true },
    ],
    [
      'override added under a link share',
      [user(ALICE, 'manage'), link('edit')],
      [user(ALICE, 'manage'), link('edit'), user(BOB, 'read')],
      false,
      { expands: true, contracts: true },
    ],
    ['Role level raised', [role(ROLE, 'read'), user(ALICE, 'manage')], [role(ROLE, 'edit'), user(ALICE, 'manage')], false, { expands: true, contracts: false }],
    ['Role removed', [role(ROLE, 'read'), user(ALICE, 'manage')], [user(ALICE, 'manage')], false, { expands: false, contracts: true }],
    ['link share enabled alone', [user(ALICE, 'manage')], [user(ALICE, 'manage'), link('read')], false, { expands: true, contracts: false }],
    ['link share disabled alone', [user(ALICE, 'manage'), link('read')], [user(ALICE, 'manage')], false, { expands: false, contracts: true }],
    ['retained policy reused', [user(ALICE, 'manage')], [user(ALICE, 'manage')], true, { expands: true, contracts: true }],
    ['identical', [role(ROLE, 'read'), user(ALICE, 'manage')], [role(ROLE, 'read'), user(ALICE, 'manage')], false, { expands: false, contracts: false }],
  ] as const)('AC-06/09: %s', (_name, before, after, reuse, expected) => {
    expect(run([...before], [...after], reuse)).toEqual(expected);
  });

  it('AC-06: the answer is a function of the bindings only (it does not take a membership or a claim)', () => {
    expect(computeNonAdminExpandsContracts.length).toBe(1);
  });
});

describe('link share', () => {
  it('AC-08: change classification and the fixed explanation text', () => {
    expect(linkShareChange(null, 'edit')).toBe('enabled');
    expect(linkShareChange('read', 'edit')).toBe('raised');
    expect(linkShareChange('edit', 'read')).toBe('lowered');
    expect(linkShareChange('read', null)).toBe('disabled');
    expect(linkShareChange('read', 'read')).toBe('unchanged');
    expect(linkShareExplanation('enabled', 'edit')).toBe(
      'Signed-in users who open a link to any page governed by this policy can get up to edit through the link. What each person actually gets also depends on their other permissions on the page.',
    );
    expect(linkShareExplanation('raised', 'edit')).toBe(linkShareExplanation('enabled', 'edit'));
    expect(linkShareExplanation('lowered', 'read')).toBe('Links to pages governed by this policy no longer give more than read.');
    expect(linkShareExplanation('disabled', null)).toBe('Links to pages governed by this policy no longer give access.');
    expect(linkShareExplanation('unchanged', 'read')).toBeNull();
  });

  it('AC-09: an exact override dropped or lowered under a link share loosens, otherwise not', () => {
    expect(overrideLoosenedUnderLink([user(BOB, 'none'), link('edit')], [link('edit')])).toBe(true);
    expect(overrideLoosenedUnderLink([user(BOB, 'edit'), link('edit')], [user(BOB, 'read'), link('edit')])).toBe(true);
    expect(overrideLoosenedUnderLink([link('edit')], [link('edit'), user(BOB, 'read')])).toBe(false);
    expect(overrideLoosenedUnderLink([user(BOB, 'none')], [])).toBe(false);
  });
});

describe('principals and structural MANAGE from evidence', () => {
  it('AC-07: Role and user principals must be active and everyone must be the protected implicit-all Role', () => {
    const requested = [
      { index: 0, binding: role(ROLE, 'read') },
      { index: 1, binding: role(id('7'), 'read') },
      { index: 2, binding: user(BOB, 'read') },
      { index: 3, binding: user(id('8'), 'read') },
      { index: 4, binding: role(EVERYONE, 'read') },
    ];
    expect(validateBindingsAgainstEvidence(requested, baseEvidence())).toEqual([
      { index: 1, code: 'inactive-principal' },
      { index: 3, code: 'inactive-principal' },
    ]);
    expect(validateBindingsAgainstEvidence(requested, baseEvidence({ everyone: null }))).toEqual([{ index: 0, code: 'everyone-invalid' }]);
  });

  it('AC-07: principal validation does not depend on how many active users were scanned', () => {
    const requested = [{ index: 0, binding: user(BOB, 'read') }];
    expect(validateBindingsAgainstEvidence(requested, baseEvidence({ users: null, limit: 'activeUsers' }))).toEqual([]);
  });

  it('AC-03: structural MANAGE needs MANAGE under every policy the region points at, on the proposer own principals', () => {
    const onlyAlice = (policies: EvidencePolicy[], proposer = person(ALICE, { roleIds: [ROLE] })) =>
      baseEvidence({
        proposer,
        policies,
        pages: [
          { pageId: id('6'), path: '/a', status: 'published', creator: null, accessGeneration: 1, policyId: POLICY, transitioning: false },
          { pageId: id('7'), path: '/b', status: 'published', creator: null, accessGeneration: 1, policyId: PARENT, transitioning: false },
        ],
        target: {
          pageId: PAGE,
          path: '/p',
          status: null,
          creator: null,
          accessGeneration: 1,
          pointer: PARENT,
          transitioning: false,
          mode: 'install',
          governingPolicyId: PARENT,
          parentPolicyId: null,
          retainedPolicyId: null,
          retainedReferenced: false,
        },
      });
    const manage = [policy(POLICY, [role(ROLE, 'manage')]), policy(PARENT, [user(ALICE, 'manage')])];
    expect(authorizeStructuralFromEvidence(onlyAlice(manage))).toBe('allow');
    expect(authorizeStructuralFromEvidence(onlyAlice([policy(POLICY, [role(ROLE, 'edit')]), policy(PARENT, [user(ALICE, 'manage')])]))).toBe('forbidden');
    expect(authorizeStructuralFromEvidence(onlyAlice([policy(POLICY, null), policy(PARENT, [user(ALICE, 'manage')])]))).toBe('unavailable');
    // a link claim never counts, and an exact none override beats the Role
    expect(
      authorizeStructuralFromEvidence(onlyAlice([policy(POLICY, [role(ROLE, 'manage'), user(ALICE, 'none')]), policy(PARENT, [user(ALICE, 'manage')])])),
    ).toBe('forbidden');
    expect(
      authorizeStructuralFromEvidence(
        onlyAlice([policy(POLICY, [link('edit'), user(ALICE, 'manage')]), policy(PARENT, [user(ALICE, 'manage')])], person(ALICE, { claimPageIds: [id('6')] })),
      ),
    ).toBe('allow');
  });
});

describe('manager guard on evidence (R-6)', () => {
  const guard = (afterBindings: B[], activeUserIds: string[]) => {
    const evidence = replaceEvidence([user(ALICE, 'manage'), role(ROLE, 'read')], [], { activeUserIds });
    return assessAccessChangeManagerGuard(evidence, replaceIntent(afterBindings), 'exact-user');
  };

  it('AC-11: a non-admin plan needs an active exact-user MANAGE binding; Roles and everyone do not count', () => {
    expect(guard([role(ROLE, 'manage')], [ALICE]).violations).toEqual([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'no-exact-user-manager', policyId: POLICY }]);
    expect(guard([user(ALICE, 'manage')], [ALICE]).violations).toEqual([]);
    expect(guard([user(ALICE, 'manage')], []).violations).toHaveLength(1);
    expect(guard([role(ROLE, 'manage'), user(BOB, 'none')], [ALICE, BOB]).noActionableManager).toBe(true);
    expect(guard([user(ALICE, 'manage')], [ALICE]).alreadyManagerlessPolicyIds).toEqual([]);
  });

  it('AC-11: an admin plan uses the finder results in the evidence: transition vs already-managerless', () => {
    const evidence = (before: string[], after: string[]) =>
      replaceEvidence([user(ALICE, 'manage')], [], { witnessRule: 'any', witnesses: { [WITNESS_BEFORE]: before, [WITNESS_AFTER]: after } });
    const intent = replaceIntent([role(ROLE, 'read')]);
    expect(assessAccessChangeManagerGuard(evidence([`user:${ALICE}`], []), intent, 'any').violations).toEqual([
      { code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: POLICY },
    ]);
    expect(assessAccessChangeManagerGuard(evidence([], []), intent, 'any').violations).toEqual([
      { code: 'NO_ACTIONABLE_MANAGER', reason: 'already-managerless', policyId: POLICY },
    ]);
    const ok = assessAccessChangeManagerGuard(evidence([], [`role:${ROLE}`]), intent, 'any');
    expect(ok.violations).toEqual([]);
    expect(ok.alreadyManagerlessPolicyIds).toEqual([POLICY]);
  });

  it('AC-11: an incomplete capture reaches no verdict', () => {
    const evidence = replaceEvidence([user(ALICE, 'manage')], [], { limit: 'deadline' });
    expect(assessAccessChangeManagerGuard(evidence, replaceIntent([role(ROLE, 'read')]), 'exact-user')).toEqual({
      violations: [],
      alreadyManagerlessPolicyIds: [],
      noActionableManager: null,
    });
  });
});

describe('evaluation arithmetic', () => {
  const evaluate = (before: B[], after: B[], users: EvidenceUser[], over: Partial<AccessChangeEvidence> = {}) =>
    computeAccessChangeEvaluation(replaceEvidence(before, users, over), replaceIntent(after), new Date('2026-10-24T00:00:00Z')) as AccessChangeEvaluation;

  it('AC-08/09: counts follow exact-user over Role merging, claims and everyone', () => {
    const users = [
      person(ALICE, { roleIds: [ROLE] }),
      person(BOB, { roleIds: [ROLE] }),
      person(CAROL),
      person(DAVE, { claimPageIds: [PAGE] }),
      person(EVE, { roleIds: [ROLE], claimPageIds: [PAGE] }),
    ];
    const result = evaluate(
      [user(ALICE, 'manage'), role(ROLE, 'read'), link('read')],
      [user(ALICE, 'manage'), role(ROLE, 'read'), link('edit'), user(BOB, 'none')],
      users,
    );
    expect(result.impact.counts).toMatchObject({
      usersLosingRead: 1,
      usersGainingRead: 0,
      policyUserPairsLosingRead: 1,
      pageUserPairsLosingRead: 1,
      pageUserPairsGainingRead: 0,
      governedPageCount: 1,
      descendantPageCount: 0,
      affectedPolicyCount: 1,
    });
    expect(result.diff).toMatchObject({ kind: 'page-policy', linkShare: { before: 'read', after: 'edit', change: 'raised' } });
    expect(result.risk.expands).toBe(true);
    expect(result.risk.contracts).toBe(true);
  });

  it('AC-08: a link share enabled with nobody holding a claim is an expansion with zero people', () => {
    const result = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), link('edit')], [person(ALICE), person(BOB)]);
    expect(result.impact.counts).toMatchObject({ usersGainingRead: 0, pageUserPairsGainingRead: 0 });
    expect(result.risk.expands).toBe(true);
    expect(result.diff).toMatchObject({ linkShare: { change: 'enabled' } });
  });

  it('AC-08: exact-user none cannot claim and exact-user read stays read, an existing claim holder rises', () => {
    const users = [
      person(BOB, { claimPageIds: [PAGE] }),
      person(CAROL, { claimPageIds: [PAGE] }),
      person(DAVE, { roleIds: [ROLE] }),
      person(EVE, { roleIds: [ROLE], claimPageIds: [PAGE] }),
    ];
    const result = evaluate(
      [user(ALICE, 'manage'), user(BOB, 'none'), user(CAROL, 'read'), role(ROLE, 'read'), link('read')],
      [user(ALICE, 'manage'), user(BOB, 'none'), user(CAROL, 'read'), role(ROLE, 'read'), link('edit')],
      users,
    );
    // nothing crosses the read line: Bob none stays none, Carol stays read, Dave and Eve already read
    expect(result.impact.counts).toMatchObject({ usersLosingRead: 0, usersGainingRead: 0, pageUserPairsGainingRead: 0, pageUserPairsLosingRead: 0 });
    // Eve rises read -> edit through her Role+claim maximum: an increase, found by the exact internal judgement
    expect(result.risk.expands).toBe(true);
  });

  it('AC-09: removing a none override is an expansion for the admin view only when someone gains', () => {
    const before = [user(ALICE, 'manage'), role(ROLE, 'edit'), user(BOB, 'none')];
    const after = [user(ALICE, 'manage'), role(ROLE, 'edit')];
    const withMember = evaluate(before, after, [person(BOB, { roleIds: [ROLE] })]);
    const without = evaluate(before, after, [person(BOB)]);
    expect(withMember.risk.expands).toBe(true);
    expect(withMember.impact.counts.usersGainingRead).toBe(1);
    expect(without.risk.expands).toBe(false);
    expect(withMember.nonAdminDirection).toEqual(without.nonAdminDirection);
    expect(withMember.nonAdminDirection).toEqual({ expands: true, contracts: true });
  });

  it('AC-09: a draft page is counted only for its creator', () => {
    const users = [person(ALICE), person(BOB, { roleIds: [ROLE] }), person(CAROL, { roleIds: [ROLE] })];
    const draft = { pageId: id('6'), path: '/d', status: 'draft', creator: BOB, accessGeneration: 1, policyId: POLICY, transitioning: false };
    const result = evaluate([user(ALICE, 'manage'), role(ROLE, 'read')], [user(ALICE, 'manage')], users, {
      pages: [{ pageId: PAGE, path: '/p', status: 'published', creator: ALICE, accessGeneration: 1, policyId: POLICY, transitioning: false }, draft],
    });
    // two readers lose the published page, only the creator loses the draft
    expect(result.impact.counts.pageUserPairsLosingRead).toBe(2 + 1);
    expect(result.impact.counts.draftPageCount).toBe(1);
    expect(result.impact.counts.governedPageCount).toBe(2);
    expect(result.impact.counts.descendantPageCount).toBe(1);
  });

  it('AC-10: a pair limit is a blocker and every count is null, never zero', () => {
    const users = Array.from({ length: 500 }, (_, i) => person(i.toString(16).padStart(24, '0')));
    const manyPages = Array.from({ length: 1001 }, (_, i) => ({
      pageId: (i + 1).toString(16).padStart(24, '0'),
      path: `/m${i}`,
      status: 'published',
      creator: null,
      accessGeneration: 1,
      policyId: POLICY,
      transitioning: false,
    }));
    const result = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], users, { pages: manyPages });
    expect(result.impact).toMatchObject({
      complete: false,
      truncated: true,
      countsVisibility: 'admin',
      blockers: [{ code: 'IMPACT_INCOMPLETE', limit: 'userPagePairs' }],
    });
    expect(Object.values(result.impact.counts).every((v) => v === null)).toBe(true);
    expect(result.approvable).toBe(false);
  });

  it('AC-10: an evidence limit blocks approval and nulls the counts', () => {
    const result = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], [], { limit: 'activeUsers', users: null });
    expect(result.impact.blockers).toEqual([{ code: 'IMPACT_INCOMPLETE', limit: 'activeUsers' }]);
    expect(result.impact.counts.usersLosingRead).toBeNull();
    const unstable = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], [], { limit: 'unstable' });
    expect(unstable.impact).toMatchObject({ unstable: true, truncated: false, complete: false });
  });

  it('AC-04: no change is a blocker and the display candidates are the first 50 pages by id', () => {
    const same = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage')], []);
    expect(same.hasChanges).toBe(false);
    expect(same.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);
    expect(same.approvable).toBe(false);

    const pages = Array.from({ length: 60 }, (_, i) => ({
      pageId: (60 - i).toString(16).padStart(24, '0'),
      path: `/m${i}`,
      status: 'published',
      creator: null,
      accessGeneration: 1,
      policyId: POLICY,
      transitioning: false,
    }));
    const many = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], [person(ALICE)], { pages });
    expect(many.impact.pages).toHaveLength(50);
    expect(many.impact.pages.map((p) => p.pageId)).toEqual([...many.impact.pages.map((p) => p.pageId)].sort());
    expect(many.impact.displayTruncated).toBe(true);
    expect(many.impact.hiddenCount).toBe(0);
  });

  it('AC-04: blockers, policy ids and pages come out in a fixed order whatever order the evidence was read in', () => {
    const pagesA = [id('6'), id('7'), id('8')].map((pageId) => ({
      pageId,
      path: `/${pageId}`,
      status: 'published',
      creator: null,
      accessGeneration: 1,
      policyId: POLICY,
      transitioning: false,
    }));
    const forward = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], [person(ALICE)], { pages: pagesA });
    const backward = evaluate([user(ALICE, 'manage')], [user(ALICE, 'manage'), role(ROLE, 'read')], [person(ALICE)], { pages: [...pagesA].reverse() });
    expect(backward.impact.pages).toEqual(forward.impact.pages);
  });
});

describe('re-evaluation match (R-7)', () => {
  const evaluateWith = (users: EvidenceUser[], after: B[], witnessRule: 'any' | 'exact-user', over: Partial<AccessChangeEvidence> = {}) =>
    computeAccessChangeEvaluation(
      replaceEvidence([user(ALICE, 'manage'), link('read')], users, { witnessRule, ...over }),
      replaceIntent(after),
      new Date('2026-10-24T00:00:00Z'),
    ) as AccessChangeEvaluation;
  const after: B[] = [user(ALICE, 'manage'), link('read'), role(ROLE, 'edit')];

  it('AC-06: an exact-user plan stays the same when a Role gains a member or a claim appears; a binding level change differs', () => {
    const stored = evaluateWith([person(ALICE), person(BOB, { roleIds: [ROLE] })], after, 'exact-user');
    const moved = evaluateWith([person(ALICE), person(BOB), person(CAROL, { roleIds: [ROLE] })], after, 'exact-user');
    const claimed = evaluateWith([person(ALICE), person(BOB, { claimPageIds: [PAGE] })], after, 'exact-user');
    expect(compareAccessChangeEvidence({ witnessRule: 'exact-user', evaluation: stored }, moved)).toBe('same');
    expect(compareAccessChangeEvidence({ witnessRule: 'exact-user', evaluation: stored }, claimed)).toBe('same');
    const changed = evaluateWith([person(ALICE)], [user(ALICE, 'manage'), link('read'), role(ROLE, 'comment')], 'exact-user');
    expect(compareAccessChangeEvidence({ witnessRule: 'exact-user', evaluation: stored }, changed)).toBe('different');
  });

  it('AC-06: an admin plan stays the same when only the counts change, and differs when the direction does', () => {
    const stored = evaluateWith([person(ALICE), person(BOB, { roleIds: [ROLE] })], [user(ALICE, 'manage'), link('read'), role(ROLE, 'read')], 'any');
    const fewer = evaluateWith(
      [person(ALICE), person(BOB, { roleIds: [ROLE] }), person(CAROL, { roleIds: [ROLE] })],
      [user(ALICE, 'manage'), link('read'), role(ROLE, 'read')],
      'any',
    );
    expect(fewer.impact.counts).not.toEqual(stored.impact.counts);
    expect(compareAccessChangeEvidence({ witnessRule: 'any', evaluation: stored }, fewer)).toBe('same');
    const moved = evaluateWith([person(ALICE), person(BOB)], [user(ALICE, 'manage'), link('read'), role(ROLE, 'read')], 'any');
    expect(moved.risk.expands).not.toBe(stored.risk.expands);
    expect(compareAccessChangeEvidence({ witnessRule: 'any', evaluation: stored }, moved)).toBe('different');
  });

  it('AC-04: a generated Role id and the evaluation time do not make two evaluations differ', () => {
    const intent = (generatedRoleId: string): AccessChangeIntent => ({
      kind: 'role.create',
      generatedRoleId,
      values: { displayName: 'X' },
      normalizedName: 'x',
    });
    const make = (generatedRoleId: string, at: string) =>
      computeAccessChangeEvaluation(baseEvidence({ witnessRule: 'any' }), intent(generatedRoleId), new Date(at)) as AccessChangeEvaluation;
    const first = make(id('a'), '2026-10-24T00:00:00Z');
    const second = make(id('b'), '2026-10-24T00:00:09Z');
    expect(first.diff).not.toEqual(second.diff);
    expect(compareAccessChangeEvidence({ witnessRule: 'any', evaluation: first }, second)).toBe('same');
  });

  it('AC-11: a re-evaluation that now breaks the guard is reported as such', () => {
    const stored = evaluateWith([person(ALICE)], after, 'exact-user');
    const broken = evaluateWith([person(ALICE)], [role(ROLE, 'manage')], 'exact-user');
    expect(compareAccessChangeEvidence({ witnessRule: 'exact-user', evaluation: stored }, broken)).toBe('manager-guard');
  });
});

describe('role and membership evaluation', () => {
  const roleRow = {
    id: ROLE,
    stateRevision: id('9'),
    displayName: 'R',
    description: null,
    color: null,
    order: 0,
    normalizedName: 'r',
    protected: false,
    implicitAll: false,
  };

  it('AC-07: role create / update carry zero content impact and diff the attributes', () => {
    const create = computeAccessChangeEvaluation(
      baseEvidence(),
      { kind: 'role.create', generatedRoleId: id('f'), values: { displayName: 'New' }, normalizedName: 'new' },
      new Date(),
    ) as AccessChangeEvaluation;
    expect(create.diff).toMatchObject({
      kind: 'role',
      roleId: id('f'),
      attributes: { before: null, after: { displayName: 'New', description: null, color: null, order: 0, status: 'active' } },
    });
    expect(create.impact.complete).toBe(true);
    expect(create.impact.counts.usersLosingRead).toBe(0);
    const rename = computeAccessChangeEvaluation(
      baseEvidence({ targetRole: roleRow }),
      { kind: 'role.update', roleId: ROLE, values: { displayName: 'R2' }, normalizedName: 'r2' },
      new Date(),
    ) as AccessChangeEvaluation;
    expect(rename.hasChanges).toBe(true);
    expect(rename.expected.target).toEqual({ stateRevision: id('9') });
    const noop = computeAccessChangeEvaluation(
      baseEvidence({ targetRole: roleRow }),
      { kind: 'role.update', roleId: ROLE, values: { displayName: 'R' }, normalizedName: 'r' },
      new Date(),
    ) as AccessChangeEvaluation;
    expect(noop.hasChanges).toBe(false);
    expect(noop.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);
  });

  it('AC-09: removing a member counts the lost read, and a user already outside the Role is a no-change', () => {
    const intent: AccessChangeIntent = { kind: 'membership.remove', roleId: ROLE, userId: BOB };
    const member = baseEvidence({
      witnessRule: 'any',
      targetRole: roleRow,
      targetUser: { user: person(BOB, { roleIds: [ROLE] }), status: 2, active: true },
      policies: [policy(POLICY, [role(ROLE, 'read'), user(ALICE, 'manage')])],
      pages: [{ pageId: PAGE, path: '/p', status: 'published', creator: null, accessGeneration: 1, policyId: POLICY, transitioning: false }],
      users: null,
      witnesses: { [`before:${POLICY}`]: [`user:${ALICE}`] },
    });
    const removed = computeAccessChangeEvaluation(member, intent, new Date()) as AccessChangeEvaluation;
    expect(removed.diff).toMatchObject({ kind: 'membership', roleIds: { before: [ROLE], after: [] } });
    expect(removed.impact.counts).toMatchObject({
      usersLosingRead: 1,
      policyUserPairsLosingRead: 1,
      pageUserPairsLosingRead: 1,
      usersGainingRead: 0,
      affectedPolicyCount: 1,
    });
    expect(removed.risk.contracts).toBe(true);
    const outside = computeAccessChangeEvaluation(
      { ...member, targetUser: { user: person(BOB), status: 2, active: true } },
      intent,
      new Date(),
    ) as AccessChangeEvaluation;
    expect(outside.hasChanges).toBe(false);
    expect(outside.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);
    expect(outside.impact.counts.usersLosingRead).toBe(0);
  });

  it('AC-11: removing the last Role member that carries MANAGE is refused, a policy that was already manager-less is reported', () => {
    const intent: AccessChangeIntent = { kind: 'membership.remove', roleId: ROLE, userId: BOB };
    const evidence = baseEvidence({
      witnessRule: 'any',
      targetRole: roleRow,
      targetUser: { user: person(BOB, { roleIds: [ROLE] }), status: 2, active: true },
      policies: [policy(POLICY, [role(ROLE, 'manage')]), policy(PARENT, [role(ROLE, 'read')])],
      pages: [],
      users: null,
      witnesses: { [`before:${POLICY}`]: [`role:${ROLE}`], [`removal:${POLICY}`]: [], [`before:${PARENT}`]: [] },
    });
    const refused = assessAccessChangeManagerGuard(evidence, intent, 'any');
    expect(refused.violations).toEqual([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: POLICY }]);
    expect(refused.alreadyManagerlessPolicyIds).toEqual([PARENT]);
    const added = assessAccessChangeManagerGuard(evidence, { kind: 'membership.add', roleId: ROLE, userId: BOB }, 'any');
    expect(added.violations).toEqual([]);
  });
});

describe('intent preparation and slot', () => {
  it('AC-01/07: a replace is shape-checked and kept in both request and canonical order', () => {
    const result = prepareAccessChangeIntent({
      kind: 'page-policy.replace',
      pageId: PAGE,
      bindings: [
        { principalType: 'user', principalId: BOB, level: 'read' },
        { principalType: 'role', principalId: ROLE, level: 'edit' },
      ],
    });
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.intent.kind !== 'page-policy.replace') throw new Error('intent');
    expect(result.intent.bindings.map((b) => b.principalType)).toEqual(['role', 'user']);
    expect(result.intent.requested.map((r) => r.index)).toEqual([0, 1]);
    expect(
      prepareAccessChangeIntent({
        kind: 'page-policy.replace',
        pageId: PAGE,
        bindings: [{ principalType: 'linkClaimant', principalId: '*', level: 'manage' }],
      }),
    ).toEqual({
      kind: 'invalid',
      errors: [{ index: 0, code: 'link-claimant-manage-not-allowed' }],
    });
    const created = prepareAccessChangeIntent({ kind: 'role.create', values: { displayName: '  Éditors ' } }, id('f'));
    expect(created).toMatchObject({ kind: 'ok', intent: { generatedRoleId: id('f'), normalizedName: 'éditors' } });
  });

  it('AC-12: the evaluation slot is exclusive, released once, and reusable', () => {
    const first = acquireImpactEvaluationSlot();
    expect(first).not.toBeNull();
    expect(acquireImpactEvaluationSlot()).toBeNull();
    first?.();
    first?.();
    const again = acquireImpactEvaluationSlot();
    expect(again).not.toBeNull();
    again?.();
  });

  it('AC-13: withImpactEvaluationSlot is busy without calling fn while the slot is held, and releases the slot when fn throws', async () => {
    const held = acquireImpactEvaluationSlot() as () => void;
    const fn = jest.fn(async () => 'ran');
    expect(await withImpactEvaluationSlot(fn)).toEqual({ kind: 'busy' });
    expect(fn).not.toHaveBeenCalled();
    held();

    expect(await withImpactEvaluationSlot(fn)).toBe('ran');
    await expect(
      withImpactEvaluationSlot(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const afterThrow = acquireImpactEvaluationSlot();
    expect(afterThrow).not.toBeNull();
    afterThrow?.();
  });

  it('AC-04: the stability key ignores witnesses and the verdict but sees every captured version', () => {
    const a = baseEvidence({ witnesses: { x: ['a'] } });
    const b = baseEvidence({ witnesses: null, limit: 'deadline' });
    expect(evidenceStabilityKey(a)).toBe(evidenceStabilityKey(b));
    expect(evidenceStabilityKey(a)).not.toBe(evidenceStabilityKey(baseEvidence({ users: [person(BOB, { generation: 1 })] })));
  });
});

describe('evaluateAccessChangeImpact on real state', () => {
  const REAL_DEADLINE_USERS = 501;
  const bindingsOf = (...items: Array<ReturnType<typeof fixtureBinding>>) => items;
  const toIntent = (pageId: Types.ObjectId, bindings: Array<ReturnType<typeof fixtureBinding>>): AccessChangeIntent => {
    const result = prepareAccessChangeIntent({ kind: 'page-policy.replace', pageId: hexOf(pageId), bindings: bindings as never });
    if (result.kind !== 'ok') throw new Error(`intent: ${JSON.stringify(result)}`);
    return result.intent;
  };

  /** An own-policy Page governed by `bindings`, with `alice` and the other users created by the case. */
  const ownedPage = async (bindings: Array<ReturnType<typeof fixtureBinding>>, path = '/own') => {
    const pageId = newId();
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path });
    return { pageId, head };
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('pages', 'roleexternalkeys');
    await resetNonRootPolicies();
  });

  it('AC-09/11: a non-admin replace counts the readers it removes and never runs the manager finder', async () => {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    await joinRole(crowi, roleId, bob._id);
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('role', roleId, 'read')));
    const finder = jest.spyOn(bindingsModule, 'computeActionableManagers');
    const witnessRead = jest.spyOn(stateModule, 'findActiveRoleManageWitness');
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'))),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(outcome.evaluation.impact).toMatchObject({ complete: true, unstable: false, blockers: [] });
    expect(outcome.evaluation.impact.counts).toMatchObject({
      usersLosingRead: 1,
      policyUserPairsLosingRead: 1,
      pageUserPairsLosingRead: 1,
      governedPageCount: 1,
      affectedPolicyCount: 1,
    });
    expect(outcome.evaluation.approvable).toBe(true);
    expect(outcome.evaluation.risk).toMatchObject({ contracts: true, expands: false, changesInheritance: false, proposerLosesManage: false });
    expect(finder).not.toHaveBeenCalled();
    expect(witnessRead).not.toHaveBeenCalled();
  });

  it('AC-04: only the confirmation read caps the region query by the budget, so a plan evaluation is left to its overall deadline', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage')), '/capped');
    await pageUnder(null, { path: '/capped/child' });
    const budget = () => captureModule.newCaptureBudget({ deadline: Date.now() + 10_000, maxTimeMS: 2000, remainingBytes: 1 << 20 });
    const region = (limitRegionQueryTime?: boolean) =>
      captureModule.captureRegion(crowi, { rootPath: '/capped', rootPageId: pageId, after: null, limit: 5000, budget: budget(), limitRegionQueryTime });

    const scan = jest.spyOn(anchorResolverModule, 'scanRegion');
    expect((await region()).incomplete).toBeNull();
    expect((await region(true)).incomplete).toBeNull();
    expect(scan.mock.calls.map(([, input]) => input.budget !== undefined)).toEqual([false, true]);

    // A batch the server cuts short is an incomplete read only where the cap was asked for.
    scan.mockRestore();
    const cut = jest.spyOn(anchorResolverModule, 'scanRegion').mockRejectedValue(new AuthorizationReadBudgetExceededError());
    expect((await region(true)).incomplete).toBe('deadline');
    cut.mockRestore();

    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('linkClaimant', '*', 'read'))),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome.kind).toBe('evaluated');
  });

  it('AC-11: an admin replace asks the finder for the before and after bindings and refuses a transition to nobody', async () => {
    const alice = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    await joinRole(crowi, roleId, alice._id);
    const { pageId, head } = await ownedPage(bindingsOf(fixtureBinding('role', roleId, 'manage')));
    const finder = jest.spyOn(bindingsModule, 'computeActionableManagers');
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('role', roleId, 'read'))),
      proposerId: alice._id,
      witnessRule: 'any',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(finder).toHaveBeenCalledTimes(2);
    expect(outcome.evaluation.guard.violations).toEqual([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: hexOf(head._id) }]);
    expect(outcome.evaluation.approvable).toBe(false);
    expect(outcome.evaluation.impact.blockers).toEqual([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: hexOf(head._id) }]);
  });

  it('AC-07: the evaluation never calls the readers R-7 forbids', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage')));
    const forbidden = [
      jest.spyOn(bindingsModule, 'validatePageAccessBindings'),
      jest.spyOn(stateModule, 'assessManagerLoss'),
      jest.spyOn(anchorResolverModule, 'listPolicyReferences'),
      jest.spyOn(anchorResolverModule, 'nestedAnchors'),
    ];
    await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('linkClaimant', '*', 'read'))),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    for (const spy of forbidden) expect(spy).not.toHaveBeenCalled();
  });

  it('AC-07: an unusable principal is reported by index, an inactive Role or a suspended user alike', async () => {
    const alice = await makeUser(crowi);
    const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage')));
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(
        pageId,
        bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('user', suspended._id, 'read'), fixtureBinding('role', newId(), 'read')),
      ),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome).toEqual({
      kind: 'invalid-bindings',
      errors: [
        { index: 1, code: 'inactive-principal' },
        { index: 2, code: 'inactive-principal' },
      ],
    });
  });

  it('AC-10: more than 500 active users is a blocker, and binding a 502nd active user is still valid', async () => {
    await collectionOf('users').deleteMany({});
    const alice = await makeUser(crowi);
    const User = crowi.model('User');
    await collectionOf('users').insertMany(
      Array.from({ length: REAL_DEADLINE_USERS }, (_, i) => ({
        _id: newId(),
        status: User.STATUS_ACTIVE,
        name: `n${i}`,
        username: `big${i}`,
        email: `big${i}@x.test`,
      })),
    );
    const last = newId();
    await collectionOf('users').insertOne({ _id: last, status: User.STATUS_ACTIVE, name: 'last', username: 'last', email: 'last@x.test' });
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage')));
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('user', last, 'read'))),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(outcome.evaluation.impact).toMatchObject({ complete: false, truncated: true, blockers: [{ code: 'IMPACT_INCOMPLETE', limit: 'activeUsers' }] });
    expect(Object.values(outcome.evaluation.impact.counts).every((v) => v === null)).toBe(true);
    expect(outcome.evaluation.approvable).toBe(false);
    await collectionOf('users').deleteMany({});
  });

  it('AC-10: a state change between the two captures makes the result unstable', async () => {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('role', roleId, 'read')));
    const original = captureModule.captureActiveUsers;
    let calls = 0;
    jest.spyOn(captureModule, 'captureActiveUsers').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++calls === 1) await joinRole(crowi, roleId, bob._id);
      return result;
    });
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'))),
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(outcome.evaluation.impact).toMatchObject({
      complete: false,
      unstable: true,
      truncated: false,
      blockers: [{ code: 'IMPACT_INCOMPLETE', limit: 'unstable' }],
    });
    expect(outcome.evaluation.approvable).toBe(false);
  });

  it('AC-10: a second evaluation while one runs is busy, and the slot comes back afterwards', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await ownedPage(bindingsOf(fixtureBinding('user', alice._id, 'manage')));
    const intent = toIntent(pageId, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('linkClaimant', '*', 'read')));
    const release = acquireImpactEvaluationSlot();
    expect(await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' })).toEqual({ kind: 'busy' });
    release?.();
    expect((await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' })).kind).toBe('evaluated');
  });

  it('AC-03: an install is refused when the proposer lacks MANAGE on a policy the region points at, and incomplete past 5,000 Pages', async () => {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const parentAnchor = newId();
    const parentHead = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', alice._id, 'manage')), { kind: 'page', anchorPageId: parentAnchor });
    await pageUnder(parentHead, { _id: parentAnchor, path: '/t' });
    const target = await pageUnder(parentHead, { path: '/t/x' });
    const otherHead = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', bob._id, 'manage')), { kind: 'page', anchorPageId: newId() });
    await pageUnder(otherHead, { path: '/t/x/child' });
    const intent = toIntent(target, bindingsOf(fixtureBinding('user', alice._id, 'manage')));
    expect((await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' })).kind).toBe('forbidden');

    await collectionOf('pages').deleteMany({ path: '/t/x/child' });
    const ok = await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' });
    expect(ok.kind).toBe('evaluated');
    if (ok.kind === 'evaluated') {
      expect(ok.evaluation.diff).toMatchObject({ kind: 'page-policy', policyState: { before: 'inherited', after: 'explicit' } });
      expect(ok.evaluation.risk.changesInheritance).toBe(true);
    }

    await collectionOf('pages').insertMany(
      Array.from({ length: 5001 }, (_, i) => ({
        _id: newId(),
        path: `/t/x/bulk${i}`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: parentHead._id,
      })),
    );
    expect(await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' })).toEqual({
      kind: 'region-incomplete',
      limit: 'pages',
    });
  });

  it('AC-07/11: membership removal of a non-member is a no-change that never runs the removal finder; a real removal is evaluated', async () => {
    const admin = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const carol = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    await joinRole(crowi, roleId, bob._id);
    await ownedPage(bindingsOf(fixtureBinding('role', roleId, 'manage')));
    const finder = jest.spyOn(bindingsModule, 'computeActionableManagers');
    const intent = (userId: Types.ObjectId): AccessChangeIntent => ({ kind: 'membership.remove', roleId: hexOf(roleId), userId: hexOf(userId) });

    const outsider = await evaluateAccessChangeImpact(crowi, { intent: intent(carol._id), proposerId: admin._id, witnessRule: 'any' });
    expect(outsider.kind).toBe('evaluated');
    if (outsider.kind === 'evaluated') {
      expect(outsider.evaluation.hasChanges).toBe(false);
      expect(outsider.evaluation.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);
    }
    expect(finder).not.toHaveBeenCalled();

    const member = await evaluateAccessChangeImpact(crowi, { intent: intent(bob._id), proposerId: admin._id, witnessRule: 'any' });
    expect(member.kind).toBe('evaluated');
    if (member.kind === 'evaluated') {
      expect(member.evaluation.guard.violations).toMatchObject([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition' }]);
      expect(member.evaluation.diff).toMatchObject({ kind: 'membership', roleIds: { before: [hexOf(roleId)], after: [] } });
    }
    expect((await evaluateAccessChangeImpact(crowi, { intent: intent(newId()), proposerId: admin._id, witnessRule: 'any' })).kind).toBe('not-found');
    expect(
      (
        await evaluateAccessChangeImpact(crowi, {
          intent: { kind: 'membership.add', roleId: hexOf(newId()), userId: hexOf(bob._id) },
          proposerId: admin._id,
          witnessRule: 'any',
        })
      ).kind,
    ).toBe('not-found');
  });

  it('blocks a membership change of a Role that a provider manages, or that two providers claim', async () => {
    useAuthDrivers(crowi, { syncing: ['fake', 'other'], plain: ['plain'] });
    const admin = await makeUser(crowi);
    const member = await makeUser(crowi);
    const outsider = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    await joinRole(crowi, roleId, member._id);
    const evaluate = async (kind: 'membership.add' | 'membership.remove') => {
      const userId = hexOf(kind === 'membership.add' ? outsider._id : member._id);
      const outcome = await evaluateAccessChangeImpact(crowi, { intent: { kind, roleId: hexOf(roleId), userId }, proposerId: admin._id, witnessRule: 'any' });
      if (outcome.kind !== 'evaluated') throw new Error(outcome.kind);
      return { blockers: outcome.evaluation.impact.blockers, approvable: outcome.evaluation.approvable };
    };

    await insertRoleMapping(roleId, 'plain');
    expect(await evaluate('membership.add')).toEqual({ blockers: [], approvable: true });
    await insertRoleMapping(roleId, 'fake');
    const owned = { blockers: [{ code: 'ROLE_OWNED', provider: 'fake' }], approvable: false };
    expect(await evaluate('membership.add')).toEqual(owned);
    expect(await evaluate('membership.remove')).toEqual(owned);
    await insertRoleMapping(roleId, 'other');
    expect(await evaluate('membership.add')).toEqual({ blockers: [{ code: 'ROLE_OWNERSHIP_CONFLICT', providers: ['fake', 'other'] }], approvable: false });
  });

  it('AC-09: deleting a Role counts the members who lose what it gave, over every policy that names it', async () => {
    const admin = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const roleId = await makeRole(crowi);
    await joinRole(crowi, roleId, bob._id);
    await ownedPage(bindingsOf(fixtureBinding('user', admin._id, 'manage'), fixtureBinding('role', roleId, 'edit')), '/one');
    await ownedPage(bindingsOf(fixtureBinding('user', admin._id, 'manage'), fixtureBinding('role', roleId, 'read')), '/two');
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: { kind: 'role.delete', roleId: hexOf(roleId) },
      proposerId: admin._id,
      witnessRule: 'any',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(outcome.evaluation.impact.counts).toMatchObject({
      usersLosingRead: 1,
      policyUserPairsLosingRead: 2,
      pageUserPairsLosingRead: 2,
      affectedPolicyCount: 2,
      governedPageCount: 2,
    });
    expect(outcome.evaluation.expected.target).toMatchObject({ stateRevision: expect.any(String) });
  });

  it('AC-07/11: an inherit lands on the parent head; a suspended user in it is no reader and no witness, and no validation error arises', async () => {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const parentAnchor = newId();
    const parentHead = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('user', bob._id, 'read')), {
      kind: 'page',
      anchorPageId: parentAnchor,
    });
    await collectionOf('users').updateOne({ _id: bob._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
    await pageUnder(parentHead, { _id: parentAnchor, path: '/par' });
    const child = newId();
    const childHead = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', alice._id, 'manage')), { kind: 'page', anchorPageId: child });
    await pageUnder(childHead, { _id: child, path: '/par/kid' });
    await pageUnder(childHead, { path: '/par/kid/leaf' });
    const intent: AccessChangeIntent = { kind: 'page-policy.inherit', pageId: hexOf(child) };

    const outcome = await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind !== 'evaluated') return;
    expect(outcome.evaluation.diff).toMatchObject({
      policyState: { before: 'explicit', after: 'inherited' },
      inheritedSource: { before: null, after: { policyId: hexOf(parentHead._id), kind: 'page', path: '/par' } },
    });
    expect(outcome.evaluation.impact.counts).toMatchObject({ usersGainingRead: 0, governedPageCount: 2, descendantPageCount: 1 });
    expect(outcome.evaluation.guard.violations).toEqual([]);

    await collectionOf('users').updateOne({ _id: alice._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
    const lost = await evaluateAccessChangeImpact(crowi, { intent, proposerId: alice._id, witnessRule: 'exact-user' });
    expect(lost.kind).toBe('evaluated');
    if (lost.kind === 'evaluated') {
      expect(lost.evaluation.guard.violations).toEqual([{ code: 'NO_ACTIONABLE_MANAGER', reason: 'no-exact-user-manager', policyId: hexOf(parentHead._id) }]);
    }
  });

  it('AC-07: an inherit on a Page that already inherits is a no-change', async () => {
    const alice = await makeUser(crowi);
    const parentAnchor = newId();
    const parentHead = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', alice._id, 'manage')), { kind: 'page', anchorPageId: parentAnchor });
    await pageUnder(parentHead, { _id: parentAnchor, path: '/pp' });
    const leaf = await pageUnder(parentHead, { path: '/pp/leaf' });
    const outcome = await evaluateAccessChangeImpact(crowi, {
      intent: { kind: 'page-policy.inherit', pageId: hexOf(leaf) },
      proposerId: alice._id,
      witnessRule: 'exact-user',
    });
    expect(outcome.kind).toBe('evaluated');
    if (outcome.kind === 'evaluated') {
      expect(outcome.evaluation.hasChanges).toBe(false);
      expect(outcome.evaluation.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);
    }
  });

  it('AC-13: evaluateAccessChangeImpactInSlot never touches the slot, evaluateAccessChangeImpact still reports busy while it is held, and both give one result', async () => {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const anchor = newId();
    const head = await publishPolicy(crowi, bindingsOf(fixtureBinding('user', alice._id, 'manage'), fixtureBinding('user', bob._id, 'read')), {
      kind: 'page',
      anchorPageId: anchor,
    });
    await pageUnder(head, { _id: anchor, path: '/slot-page' });
    const input = {
      intent: { kind: 'page-policy.inherit', pageId: hexOf(anchor) } as AccessChangeIntent,
      proposerId: alice._id,
      witnessRule: 'any' as const,
      now: new Date('2030-01-01T00:00:00.000Z'),
    };

    const held = acquireImpactEvaluationSlot() as () => void;
    expect(await evaluateAccessChangeImpact(crowi, input)).toEqual({ kind: 'busy' });
    const inSlot = await evaluateAccessChangeImpactInSlot(crowi, input);
    expect(inSlot.kind).toBe('evaluated');
    // Inside a held slot it does not report busy, and the slot is still held afterwards.
    expect(acquireImpactEvaluationSlot()).toBeNull();
    held();

    const whole = await evaluateAccessChangeImpact(crowi, input);
    expect(whole.kind).toBe('evaluated');
    if (whole.kind === 'evaluated' && inSlot.kind === 'evaluated') expect(whole.evaluation).toEqual(inSlot.evaluation);
    const free = acquireImpactEvaluationSlot();
    expect(free).not.toBeNull();
    free?.();
  });
});

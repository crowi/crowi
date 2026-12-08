// Plan DTO fixtures shared by the CLI plan tests: every object passes the strict contract schemas.
export const id = (n: number) => n.toString(16).padStart(24, '0');
export const PAGE = id(1);
export const ROLE = id(2);
export const USER = id(3);
export const EVERYONE = id(4);
export const PLAN = id(5);
export const NOW = '2026-10-24T00:00:00.000Z';

export const impact = (over: Record<string, unknown> = {}) => ({
  complete: true,
  truncated: false,
  unstable: false,
  evaluatedAt: NOW,
  limits: { activeUsers: 500, policies: 256, pages: 5000, userPolicyPairs: 128000, userPagePairs: 500000 },
  counts: Object.fromEntries(
    [
      'usersLosingRead',
      'usersGainingRead',
      'usersLosingManage',
      'policyUserPairsLosingRead',
      'policyUserPairsGainingRead',
      'pageUserPairsLosingRead',
      'pageUserPairsGainingRead',
      'governedPageCount',
      'descendantPageCount',
      'trashPageCount',
      'draftPageCount',
      'retainedChildAnchorCount',
      'affectedPolicyCount',
    ].map((k) => [k, null]),
  ),
  countsVisibility: 'admin',
  blockers: [],
  pages: [],
  hiddenCount: 0,
  displayTruncated: false,
  alreadyManagerlessPolicyIds: [],
  ...over,
});

export const risk = (over: Record<string, unknown> = {}) => ({
  expands: false,
  contracts: true,
  changesInheritance: false,
  proposerLosesManage: false,
  approverLosesManage: false,
  noActionableManager: false,
  ...over,
});

export const pageDiff = (over: Record<string, unknown> = {}) => ({
  kind: 'page-policy',
  pageId: PAGE,
  path: '/team/doc',
  policyState: { before: 'inherited', after: 'explicit' },
  bindings: {
    before: [],
    after: [
      { principalType: 'role', principalId: ROLE, level: 'read' },
      { principalType: 'user', principalId: USER, level: 'manage' },
      { principalType: 'user', principalId: id(99), level: 'edit' },
    ],
  },
  inheritedSource: { before: { policyId: id(7), kind: 'page', path: '/team' }, after: { policyId: id(8), kind: 'root', path: null } },
  linkShare: { before: null, after: 'read', change: 'enabled', explanation: 'link sharing grants read to anyone with the link' },
  ...over,
});

export const evaluation = (over: Record<string, unknown> = {}) => ({
  command: { kind: 'page-policy.inherit', pageId: PAGE },
  hasChanges: true,
  diff: pageDiff(),
  impact: impact(),
  risk: risk(),
  approvable: true,
  everyoneRoleId: EVERYONE,
  roleNames: { [ROLE]: 'Editors' },
  userNames: { [USER]: { name: 'Alice', username: 'alice' } },
  ...over,
});

export const execution = (over: Record<string, unknown> = {}) => ({
  outcome: 'applied',
  pendingReason: null,
  failureCode: null,
  operationFailureCode: null,
  retryAt: null,
  ...over,
});

export const plan = (over: Record<string, unknown> = {}) => ({
  planId: PLAN,
  state: 'proposed',
  staleReason: null,
  proposerId: USER,
  createdAt: NOW,
  expiresAt: NOW,
  reviewUrl: `https://wiki.example.com/_access-change-plans/${PLAN}`,
  creationKey: 'k'.repeat(22),
  replay: false,
  digest: 'd',
  restoreOfOperationId: null,
  execution: null,
  capabilities: { canReview: true, canApprove: false, canResume: false, canReject: true },
  details: evaluation(),
  ...over,
});

export const preview = (over: Record<string, unknown> = {}) => ({ ...evaluation(), previewDigest: 'digest-1', ...over });

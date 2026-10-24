import { execFileSync } from 'node:child_process';

import { AccessChangePlanSchema, AccessChangePreviewSchema, IDEMPOTENCY_KEY_PATTERN } from '@crowi/api-contract';

import {
  ACCESS_PLAN_SCOPES,
  creationKeyFor,
  decodeAccessChangeExit,
  planReadScopeHint,
  ROLES_PLAN_SCOPES,
  renderAccessChangeResult,
  reportAccessChangeError,
  resendCommandFor,
  shellQuote,
} from './access-change-result';
import { ADHOC_ALIAS } from './config';
import { CliError, EXIT } from './http';

const id = (n: number) => n.toString(16).padStart(24, '0');
const PAGE = id(1);
const ROLE = id(2);
const USER = id(3);
const EVERYONE = id(4);
const PLAN = id(5);
const NOW = '2026-10-24T00:00:00.000Z';

const impact = (over: Record<string, unknown> = {}) => ({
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

const risk = (over: Record<string, unknown> = {}) => ({
  expands: false,
  contracts: true,
  changesInheritance: false,
  proposerLosesManage: false,
  approverLosesManage: false,
  noActionableManager: false,
  ...over,
});

const pageDiff = (over: Record<string, unknown> = {}) => ({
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

const evaluation = (over: Record<string, unknown> = {}) => ({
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

const execution = (over: Record<string, unknown> = {}) => ({
  outcome: 'applied',
  pendingReason: null,
  failureCode: null,
  operationFailureCode: null,
  retryAt: null,
  ...over,
});

const plan = (over: Record<string, unknown> = {}) => ({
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

const preview = (over: Record<string, unknown> = {}) => ({ ...evaluation(), previewDigest: 'digest-1', ...over });

const globals = { json: false, quiet: false };

let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;
beforeEach(() => {
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  stdout.mockRestore();
  stderr.mockRestore();
});

const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');
const err = () => stderr.mock.calls.map((c) => String(c[0])).join('');

const cliError = (status: number, body: unknown, exitCode: number = EXIT.GENERAL) => {
  const code = (body as { error?: { code?: string } })?.error?.code;
  return new CliError(`http ${status}`, { exitCode: exitCode as never, apiCode: code, status, rawBody: body });
};
const envelope = (code: string, details?: unknown) => ({ error: { code, message: code, ...(details === undefined ? {} : { details }) } });
const apply = (e: Record<string, unknown>) => ({ kind: 'response' as const, surface: 'apply' as const, body: plan({ execution: execution(e) }) });

describe('fixtures', () => {
  it('pass the contract schemas', () => {
    expect(AccessChangePlanSchema.safeParse(plan()).success).toBe(true);
    expect(AccessChangePreviewSchema.safeParse(preview()).success).toBe(true);
  });
});

describe('decodeAccessChangeExit: responses', () => {
  it.each([
    [{ outcome: 'applied' }, 0],
    [{ outcome: 'applied-then-superseded' }, 0],
    [{ outcome: 'pending', pendingReason: 'in-progress' }, 1],
    [{ outcome: 'pending', pendingReason: 'recovery-required' }, 1],
    [{ outcome: 'failed', failureCode: 'plan-stale' }, 5],
    [{ outcome: 'failed', failureCode: 'authorization-lost' }, 3],
    [{ outcome: 'failed', failureCode: 'no-actionable-manager' }, 6],
    [{ outcome: 'failed', failureCode: 'approver-loses-manage', operationFailureCode: 'caller-loses-manage' }, 6],
    [{ outcome: 'failed', failureCode: 'recovery-closed' }, 7],
    [{ outcome: 'failed', failureCode: 'evaluation-unavailable' }, 7],
    [{ outcome: 'failed', failureCode: 'command-rejected', operationFailureCode: 'role-protected' }, 6],
    [{ outcome: 'failed', failureCode: 'command-rejected', operationFailureCode: null }, 6],
    [{ outcome: 'failed', failureCode: null }, 1],
  ])('apply %j -> %i', (e, exit) => {
    expect(decodeAccessChangeExit(apply(e))).toEqual({ exit, valid: true });
  });

  it('apply with a null execution is 1', () => {
    expect(decodeAccessChangeExit({ kind: 'response', surface: 'apply', body: plan() }).exit).toBe(1);
  });

  it('apply with an unknown outcome does not validate and is 1', () => {
    expect(decodeAccessChangeExit(apply({ outcome: 'weird' }))).toEqual({ exit: 1, valid: false });
  });

  it.each(['status', 'plan'] as const)('%s is 0 whatever the state', (surface) => {
    for (const state of ['failed', 'expired', 'rejected', 'executing']) {
      expect(decodeAccessChangeExit({ kind: 'response', surface, body: plan({ state }) }).exit).toBe(0);
    }
  });

  it('preview is 0; a body outside the schema is 1', () => {
    expect(decodeAccessChangeExit({ kind: 'response', surface: 'preview', body: preview() }).exit).toBe(0);
    expect(decodeAccessChangeExit({ kind: 'response', surface: 'preview', body: { ...preview(), extra: 1 } })).toEqual({ exit: 1, valid: false });
    expect(decodeAccessChangeExit({ kind: 'response', surface: 'status', body: { ...plan(), extra: 1 } })).toEqual({ exit: 1, valid: false });
  });
});

describe('decodeAccessChangeExit: errors', () => {
  it.each([
    ['APPROVAL_REQUIRED', 409, 1],
    ['AUTHENTICATION_REQUIRED', 401, 2],
    ['INSUFFICIENT_SCOPE', 403, 3],
    ['ADMIN_REQUIRED', 403, 3],
    ['PAGE_NOT_GRANTED', 403, 3],
    ['WEB_APPROVAL_REQUIRED', 403, 3],
    ['PAGE_NOT_FOUND', 404, 4],
    ['NOT_FOUND', 404, 4],
    ['OPERATION_NOT_FOUND', 404, 4],
    ['PLAN_STALE', 409, 5],
    ['PLAN_EXPIRED', 409, 5],
    ['PLAN_REJECTED', 409, 5],
    ['IDEMPOTENCY_KEY_CONFLICT', 409, 5],
    ['AUTHORIZATION_OPERATION_IN_PROGRESS', 409, 5],
    ['ROOT_PAGE_FOLLOWS_DEFAULT', 409, 5],
    ['RESTORE_CONFLICT', 409, 5],
    ['VALIDATION_ERROR', 400, 6],
    ['REQUEST_TOO_LARGE', 413, 6],
    ['NO_ACTIONABLE_MANAGER', 422, 6],
    ['IMPACT_INCOMPLETE', 422, 6],
    ['NO_CHANGES', 422, 6],
    ['RESTORE_UNAVAILABLE', 422, 6],
    ['IMPACT_BUSY', 503, 7],
    ['AUTHORIZATION_UNAVAILABLE', 503, 7],
    ['POLICY_MODEL_REQUIRED', 409, 7],
    ['RATE_LIMITED', 429, 1],
    ['PLAN_LIMIT_EXCEEDED', 429, 1],
    ['INTERNAL_ERROR', 500, 1],
  ])('%s (%i) -> %i', (code, status, exit) => {
    // The statusToExit default is deliberately not the table's answer for the 409 / 503 rows.
    const statusExit =
      status === 409 ? 5 : status === 503 ? 7 : status === 403 ? 3 : status === 404 ? 4 : status === 401 ? 2 : [400, 413, 422].includes(status) ? 6 : 1;
    expect(decodeAccessChangeExit({ kind: 'error', err: cliError(status, envelope(code), statusExit) }).exit).toBe(exit);
  });

  it('falls back to the status exit for an unknown code, a non-envelope body and 429', () => {
    expect(decodeAccessChangeExit({ kind: 'error', err: cliError(409, envelope('SOMETHING_NEW'), 5) }).exit).toBe(5);
    expect(decodeAccessChangeExit({ kind: 'error', err: cliError(403, 'forbidden', 3) }).exit).toBe(3);
    expect(decodeAccessChangeExit({ kind: 'error', err: cliError(429, { error: 'rate_limited' }, 1) }).exit).toBe(1);
  });
});

describe('renderAccessChangeResult', () => {
  it('prints a page plan with names, ids, inherited source, link share and the hidden marker', () => {
    const exit = renderAccessChangeResult({
      surface: 'status',
      body: plan({ replay: true, staleReason: 'evidence-changed', restoreOfOperationId: id(11) }),
      globals,
    });
    expect(exit).toBe(0);
    const text = out();
    expect(text).toContain(`planId: ${PLAN}`);
    expect(text).toContain('state: proposed');
    expect(text).toContain('staleReason: evidence-changed');
    expect(text).toContain(`restoreOfOperationId: ${id(11)}`);
    expect(text).toContain('replay: true');
    expect(text).toContain(`expiresAt: ${NOW}`);
    expect(text).toContain('diff: page /team/doc');
    expect(text).toContain(`role Editors (${ROLE}): read`);
    expect(text).toContain(`user Alice (@alice) (${USER}): manage`);
    expect(text).toContain(`user ${id(99)}: edit`);
    expect(text).toContain('inherited from (before): page /team');
    expect(text).toContain('inherited from (after): root hidden');
    expect(text).toContain('link share note: link sharing grants read to anyone with the link');
    expect(text).toContain('hasChanges: true');
    expect(text).toContain('approvable: true');
    expect(text).toContain('contracts: true');
  });

  it('falls back to the pageId for a null path and names the everyone Role', () => {
    renderAccessChangeResult({
      surface: 'status',
      body: plan({
        details: evaluation({
          diff: pageDiff({ path: null, bindings: { before: [], after: [{ principalType: 'role', principalId: EVERYONE, level: 'read' }] } }),
        }),
      }),
      globals,
    });
    expect(out()).toContain(`diff: page ${PAGE}`);
    expect(out()).toContain(`role everyone (${EVERYONE}): read`);
  });

  it('shows only non-null counts, pages, hiddenCount and display truncation', () => {
    const counts = { ...impact().counts, usersLosingRead: 2 };
    renderAccessChangeResult({
      surface: 'preview',
      body: preview({
        impact: impact({ counts, pages: [{ pageId: PAGE, path: '/a' }], hiddenCount: 3, displayTruncated: true, blockers: [{ code: 'NO_CHANGES' }] }),
      }),
      globals,
    });
    const text = out();
    expect(text).toContain('previewDigest: digest-1');
    expect(text).toContain('usersLosingRead: 2');
    expect(text).not.toContain('usersGainingRead');
    expect(text).toContain('    /a');
    expect(text).toContain('hidden pages: 3');
    expect(text).toContain('pages list truncated: more affected pages are not listed');
    expect(text).toContain('blockers: NO_CHANGES');
  });

  it('omits the hidden / truncated lines when there is nothing to say', () => {
    renderAccessChangeResult({ surface: 'preview', body: preview(), globals });
    expect(out()).not.toContain('hidden pages');
    expect(out()).not.toContain('pages list truncated');
  });

  it('writes null risk as hidden', () => {
    renderAccessChangeResult({ surface: 'preview', body: preview({ risk: risk({ noActionableManager: null, approverLosesManage: null }) }), globals });
    expect(out()).toContain('noActionableManager: hidden');
    expect(out()).toContain('approverLosesManage: hidden');
  });

  it('shows one hidden line and no hasChanges / approvable when details is null', () => {
    renderAccessChangeResult({ surface: 'status', body: plan({ details: null }), globals });
    expect(out()).toContain("details: hidden (you cannot see this plan's contents now)");
    expect(out()).not.toContain('hasChanges');
    expect(out()).not.toContain('approvable');
    expect(out()).not.toContain('diff:');
  });

  it('renders role and membership diffs with names', () => {
    const attrs = (displayName: string) => ({ displayName, description: null, color: null, order: 1, status: 'active' });
    renderAccessChangeResult({
      surface: 'status',
      body: plan({ details: evaluation({ diff: { kind: 'role', roleId: ROLE, attributes: { before: attrs('Old'), after: attrs('New') } } }) }),
      globals,
    });
    expect(out()).toContain('attributes before: displayName=Old');
    expect(out()).toContain('attributes after: displayName=New');
    stdout.mockClear();
    renderAccessChangeResult({
      surface: 'status',
      body: plan({ details: evaluation({ diff: { kind: 'membership', userId: USER, roleId: ROLE, roleIds: { before: [], after: [ROLE, id(50)] } } }) }),
      globals,
    });
    expect(out()).toContain(`membership user Alice (@alice) (${USER}) in role Editors (${ROLE})`);
    expect(out()).toContain(`roles after: Editors (${ROLE}), ${id(50)}`);
  });

  it('shows the operationFailureCode and the approver-loses-manage note, and no re-propose advice for recovery-closed', () => {
    renderAccessChangeResult({
      surface: 'apply',
      body: plan({ execution: execution({ outcome: 'failed', failureCode: 'approver-loses-manage', operationFailureCode: 'caller-loses-manage' }) }),
      globals,
    });
    expect(out()).toContain('operationFailureCode: caller-loses-manage');
    expect(out()).toContain("nothing applied: the approver would lose MANAGE. Keep the approver's MANAGE, or re-propose and acknowledge the self-loss");
    stdout.mockClear();
    const exit = renderAccessChangeResult({
      surface: 'apply',
      body: plan({ execution: execution({ outcome: 'failed', failureCode: 'recovery-closed' }) }),
      globals,
    });
    expect(exit).toBe(7);
    expect(out()).toContain('applied state not proven: check the current permissions and ask an admin. Do not re-propose this change');
    stdout.mockClear();
    renderAccessChangeResult({
      surface: 'apply',
      body: plan({ execution: execution({ outcome: 'failed', failureCode: 'command-rejected', operationFailureCode: 'role-protected' }) }),
      globals,
    });
    expect(out()).toContain('operationFailureCode: role-protected');
  });

  it('states recovery-required as a repair wait without a retry time, and flags a superseded apply', () => {
    renderAccessChangeResult({
      surface: 'apply',
      body: plan({ execution: execution({ outcome: 'pending', pendingReason: 'recovery-required' }) }),
      globals,
    });
    expect(out()).toContain('waiting for an operator to repair; no retry time');
    expect(out()).not.toContain('retryAt');
    stdout.mockClear();
    renderAccessChangeResult({ surface: 'apply', body: plan({ execution: execution({ outcome: 'applied-then-superseded' }) }), globals });
    expect(out()).toContain('not a guarantee of the current settings');
    stdout.mockClear();
    renderAccessChangeResult({
      surface: 'apply',
      body: plan({ execution: execution({ outcome: 'pending', pendingReason: 'in-progress', retryAt: NOW }) }),
      globals,
    });
    expect(out()).toContain(`retryAt: ${NOW}`);
  });

  it('points to the relative review path when reviewUrl is null', () => {
    renderAccessChangeResult({ surface: 'plan', body: plan({ reviewUrl: null }), globals });
    expect(out()).toContain(`/_access-change-plans/${PLAN}`);
    expect(out()).not.toContain('http');
  });

  it('prints one JSON object with --json and returns the apply exit', () => {
    const body = plan({ execution: execution({ outcome: 'pending', pendingReason: 'in-progress' }) });
    const exit = renderAccessChangeResult({ surface: 'apply', body, globals: { json: true } });
    expect(exit).toBe(1);
    expect(JSON.parse(out())).toEqual(body);
  });

  it('writes nothing to stdout and leaves a trail on stderr for an unexpected body', () => {
    let thrown: unknown;
    try {
      renderAccessChangeResult({
        surface: 'plan',
        body: { planId: PLAN, state: 'proposed', reviewUrl: 'https://x/r', creationKey: 'key-1', other: 'secret' },
        globals,
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CliError);
    expect((thrown as CliError).exitCode).toBe(1);
    expect(out()).toBe('');
    expect(err()).toContain('unexpected response');
    expect(err()).toContain(`planId: ${PLAN}`);
    expect(err()).toContain('reviewUrl: https://x/r');
    expect(err()).toContain('creationKey: key-1');
    expect(err()).not.toContain('secret');
  });
});

describe('creationKeyFor', () => {
  it('rejects a malformed key with exit 6', () => {
    expect(() => creationKeyFor({ idempotencyKey: 'short' })).toThrow(expect.objectContaining({ exitCode: EXIT.INVALID }));
    expect(stderr).not.toHaveBeenCalled();
  });

  it('generates a key that fits the pattern and prints it, with Target-Page only when given', () => {
    const key = creationKeyFor({});
    expect(key).toMatch(IDEMPOTENCY_KEY_PATTERN);
    expect(err()).toBe(`Idempotency-Key: ${key}\n`);
    stderr.mockClear();
    const given = creationKeyFor({ idempotencyKey: 'g'.repeat(20), targetPageId: PAGE });
    expect(given).toBe('g'.repeat(20));
    expect(err()).toBe(`Idempotency-Key: ${given}\nTarget-Page: ${PAGE}\n`);
    expect(stdout).not.toHaveBeenCalled();
  });
});

describe('scope hints', () => {
  it('names the scope sets', () => {
    expect(ACCESS_PLAN_SCOPES).toBe('pages:read pages:write page-access:propose');
    expect(ROLES_PLAN_SCOPES).toBe('pages:read pages:write roles:read roles:propose');
    const all = 'pages:read pages:write profile:read page-access:propose roles:read roles:propose';
    expect(planReadScopeHint('page-access:propose')).toBe(ACCESS_PLAN_SCOPES);
    expect(planReadScopeHint('pages:read')).toBe(ACCESS_PLAN_SCOPES);
    expect(planReadScopeHint('roles:propose')).toBe(ROLES_PLAN_SCOPES);
    expect(planReadScopeHint('roles:read')).toBe(ROLES_PLAN_SCOPES);
    expect(planReadScopeHint('other')).toBe(all);
    expect(planReadScopeHint(null)).toBe(all);
  });
});

describe('reportAccessChangeError', () => {
  const capture = (fn: () => never): CliError => {
    try {
      fn();
    } catch (e) {
      return e as CliError;
    }
    throw new Error('did not throw');
  };
  const resend = { command: 'crowi --profile staging access plan X --idempotency-key K', notes: ['note one', 'note two'] };

  it('writes details before the scope hint and uses requiredScope', () => {
    const e = capture(() =>
      reportAccessChangeError(cliError(403, envelope('INSUFFICIENT_SCOPE', { planId: PLAN, creationKey: 'ck', requiredScope: 'roles:propose' }), 3), {
        scopeHint: planReadScopeHint,
        resend: null,
      }),
    );
    expect(err()).toContain(`planId: ${PLAN}`);
    expect(err()).toContain('creationKey: ck');
    expect(e.exitCode).toBe(3);
    expect(e.message).toContain(`crowi login --scope "${ROLES_PLAN_SCOPES}"`);
  });

  it('keeps the server message for a general 403', () => {
    const e = capture(() => reportAccessChangeError(cliError(403, envelope('ADMIN_REQUIRED'), 3), { scopeHint: 'x', resend: null }));
    expect(e.exitCode).toBe(3);
    expect(e.message).toBe('http 403');
  });

  it('writes fieldErrors / formErrors for VALIDATION_ERROR and does not trust a body that fails its schema', () => {
    const e = capture(() =>
      reportAccessChangeError(cliError(400, envelope('VALIDATION_ERROR', { fieldErrors: { command: ['bad'] }, formErrors: ['form bad'] }), 6), {
        scopeHint: 'x',
        resend: null,
      }),
    );
    expect(e.exitCode).toBe(6);
    expect(err()).toContain('error: command: bad');
    expect(err()).toContain('error: form bad');
    stderr.mockClear();
    capture(() => reportAccessChangeError(cliError(409, envelope('PLAN_STALE', { planId: 'not-an-id' }), 5), { scopeHint: 'x', resend: null }));
    expect(err()).not.toContain('not-an-id');
  });

  it('maps POLICY_MODEL_REQUIRED to exit 7', () => {
    expect(capture(() => reportAccessChangeError(cliError(409, envelope('POLICY_MODEL_REQUIRED'), 5), { scopeHint: 'x', resend: null })).exitCode).toBe(7);
  });

  it('prints the reviewUrl on APPROVAL_REQUIRED with exit 1', () => {
    const e = capture(() =>
      reportAccessChangeError(cliError(409, envelope('APPROVAL_REQUIRED', { planId: PLAN, reviewUrl: 'https://w/r' }), 5), { scopeHint: 'x', resend: null }),
    );
    expect(e.exitCode).toBe(1);
    expect(err()).toContain('reviewUrl: https://w/r');
  });

  it.each([
    ['429', cliError(429, envelope('RATE_LIMITED', { retryAt: NOW }))],
    ['500', cliError(500, envelope('INTERNAL_ERROR'))],
    ['500 non-json', cliError(500, 'oops')],
    ['transport', new TypeError('fetch failed')],
  ])('prints the resend line and notes for %s', (_n, error) => {
    const e = capture(() => reportAccessChangeError(error, { scopeHint: 'x', resend }));
    expect(e.exitCode).toBe(1);
    expect(err()).toContain(`retry with the same key: ${resend.command}\nnote one\nnote two\n`);
  });

  it('does not print a resend line without resend, or for a non-retryable failure', () => {
    capture(() => reportAccessChangeError(cliError(500, envelope('INTERNAL_ERROR')), { scopeHint: 'x', resend: null }));
    capture(() => reportAccessChangeError(new TypeError('fetch failed'), { scopeHint: 'x', resend: null }));
    capture(() => reportAccessChangeError(cliError(409, envelope('PLAN_STALE'), 5), { scopeHint: 'x', resend }));
    expect(err()).not.toContain('retry with the same key');
    expect(err()).not.toContain('crowi access');
    expect(err()).not.toContain('crowi roles');
  });

  it('writes the 500 details planId / creationKey', () => {
    capture(() => reportAccessChangeError(cliError(500, envelope('INTERNAL_ERROR', { planId: PLAN, creationKey: 'ck2' })), { scopeHint: 'x', resend }));
    expect(err()).toContain(`planId: ${PLAN}`);
    expect(err()).toContain('creationKey: ck2');
  });
});

describe('resendCommandFor', () => {
  const stored = { alias: 'staging', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'secret-token' } };

  it('writes the stored profile alias and no token', () => {
    const r = resendCommandFor({ profile: stored, args: ['access', 'plan', PAGE, '--idempotency-key', 'K'] });
    expect(r.command).toBe(`crowi --profile staging access plan ${PAGE} --idempotency-key K`);
    expect(r.notes).toEqual([]);
    expect(r.command).not.toContain('secret-token');
  });

  it('writes --url and a token note for an ad-hoc profile', () => {
    const r = resendCommandFor({
      profile: { alias: ADHOC_ALIAS, endpoint: 'http://127.0.0.1:4304', tokens: { accessToken: 'secret-token' } },
      args: ['roles', 'plan'],
    });
    expect(r.command).toBe('crowi --url http://127.0.0.1:4304 roles plan');
    expect(r.notes).toEqual(['the token is not shown: rerun with the same --token or CROWI_TOKEN setting as the original command']);
    expect(r.command).not.toContain('secret-token');
  });

  it('orders the ad-hoc note before the stdin note', () => {
    const r = resendCommandFor({ profile: { alias: ADHOC_ALIAS, endpoint: 'http://h' }, args: [], stdin: true });
    expect(r.notes).toEqual([
      'the token is not shown: rerun with the same --token or CROWI_TOKEN setting as the original command',
      'the plan file was read from stdin: pipe the same content into this command again',
    ]);
    expect(resendCommandFor({ profile: stored, args: [], stdin: true }).notes).toEqual([
      'the plan file was read from stdin: pipe the same content into this command again',
    ]);
  });

  it.each([`team's wiki`, 'a b', '$(id)', 'a;b', '*'])('round-trips the profile name %j through a shell', (alias) => {
    const args = ['access', 'plan', "My Plans/o'brien.json", 'p;rm -rf.json', ''];
    const { command } = resendCommandFor({ profile: { alias, endpoint: 'https://w' }, args });
    const printed = execFileSync('/bin/sh', ['-c', command.replace(/^crowi/, `printf '%s\\0'`)])
      .toString()
      .split('\0');
    printed.pop();
    expect(printed).toEqual(['--profile', alias, ...args]);
  });
});

describe('shellQuote', () => {
  it('leaves safe words alone and quotes the rest', () => {
    expect(shellQuote('a/b._:@%+=-9')).toBe('a/b._:@%+=-9');
    expect(shellQuote('')).toBe("''");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('a b')).toBe("'a b'");
  });
});

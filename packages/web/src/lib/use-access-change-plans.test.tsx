import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getStatus, postReview, postApprove, postResume, postReject } = vi.hoisted(() => ({
  getStatus: vi.fn(),
  postReview: vi.fn(),
  postApprove: vi.fn(),
  postResume: vi.fn(),
  postReject: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: {
    'access-change-plans': {
      ':planId': {
        $get: getStatus,
        review: { $post: postReview },
        approve: { $post: postApprove },
        resume: { $post: postResume },
        reject: { $post: postReject },
      },
    },
  },
}));

import { accessChangePlanKeys, readAccessChangePlanOutcome, useAccessChangePlan, useAccessChangePlanRunner } from './use-access-change-plans';
import { adminAccessKeys, adminRoleKeys } from './use-admin-access';
import { myRolesKeys } from './use-my-roles';

const ID = 'a'.repeat(24);
const wire = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const refusal = (status: number, code: string, details?: unknown) => wire(status, { error: { code, message: code, details } });

const impact = {
  complete: true,
  truncated: false,
  unstable: false,
  evaluatedAt: '2026-01-01T00:00:00.000Z',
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
    ].map((name) => [name, 0]),
  ),
  countsVisibility: 'admin',
  blockers: [],
  pages: [],
  hiddenCount: 0,
  displayTruncated: false,
  alreadyManagerlessPolicyIds: [],
};
const risk = { expands: true, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null };
const evaluation = { hasChanges: true, impact, risk, approvable: true, everyoneRoleId: ID, roleNames: {}, userNames: {} };
const pageDetails = {
  ...evaluation,
  command: { kind: 'page-policy.inherit', pageId: ID },
  diff: {
    kind: 'page-policy',
    pageId: ID,
    path: '/a',
    policyState: { before: 'explicit', after: 'inherited' },
    bindings: { before: [], after: [] },
    inheritedSource: { before: null, after: null },
    linkShare: { before: null, after: null, change: 'unchanged', explanation: null },
  },
};
const roleDetails = {
  ...evaluation,
  command: { kind: 'role.delete', roleId: ID },
  diff: { kind: 'role', roleId: ID, attributes: { before: null, after: null } },
};

const plan = (over: Record<string, unknown> = {}) => ({
  planId: ID,
  state: 'proposed',
  staleReason: null,
  proposerId: ID,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  reviewUrl: null,
  creationKey: 'k'.repeat(16),
  replay: false,
  digest: 'digest-1',
  restoreOfOperationId: null,
  execution: null,
  capabilities: { canReview: false, canApprove: false, canResume: false, canReject: true },
  details: pageDetails,
  ...over,
});
const executing = (pendingReason: string, retryAt: string | null = null) =>
  plan({
    state: 'executing',
    execution: { outcome: 'pending', pendingReason, failureCode: null, operationFailureCode: null, retryAt },
    capabilities: { canReview: false, canApprove: false, canResume: true, canReject: false },
  });
const completed = (outcome = 'applied') =>
  plan({ state: 'completed', execution: { outcome, pendingReason: null, failureCode: null, operationFailureCode: null, retryAt: null } });

const REVIEW = {
  planId: ID,
  digest: 'digest-1',
  reviewId: 'b'.repeat(24),
  reviewDigest: 'rd',
  hasChanges: true,
  diff: roleDetails.diff,
  impact,
  risk,
  approvable: true,
  everyoneRoleId: ID,
  roleNames: {},
  userNames: {},
  requiredAcknowledgements: ['scope-expands'],
  validUntil: '2026-01-01T01:00:00.000Z',
};

function context() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return { client, wrapper };
}
const runner = (wrapper: ReturnType<typeof context>['wrapper'], actorId: string | null = 'u1') =>
  renderHook((props: { actorId: string | null }) => useAccessChangePlanRunner({ actorId: props.actorId, planId: ID }), {
    wrapper,
    initialProps: { actorId },
  });

beforeEach(() => {
  getStatus.mockReset();
  postReview.mockReset();
  postApprove.mockReset();
  postResume.mockReset();
  postReject.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('readAccessChangePlanOutcome', () => {
  it('judges by body: a 200 failed plan is still a plan, a bad body is unknown, an error code is refused', async () => {
    const failed = plan({
      state: 'failed',
      execution: { outcome: 'failed', pendingReason: null, failureCode: 'command-rejected', operationFailureCode: 'role-protected', retryAt: null },
    });
    expect((await readAccessChangePlanOutcome(wire(200, failed))).kind).toBe('plan');
    expect(await readAccessChangePlanOutcome(wire(200, { nope: 1 }))).toEqual({ kind: 'unknown', reason: 'schema' });
    expect(
      await readAccessChangePlanOutcome(
        wire(200, plan({ execution: { outcome: 'failed', pendingReason: null, failureCode: 'bogus', operationFailureCode: null, retryAt: null } })),
      ),
    ).toEqual({
      kind: 'unknown',
      reason: 'schema',
    });
    expect(await readAccessChangePlanOutcome(refusal(409, 'REVIEW_STALE', { retryAt: '2026-01-01T00:00:00.000Z' }))).toEqual({
      kind: 'refused',
      status: 409,
      code: 'REVIEW_STALE',
      retryAt: '2026-01-01T00:00:00.000Z',
    });
    const accepted = await readAccessChangePlanOutcome(wire(202, executing('in-progress', '2026-01-01T00:01:00.000Z')));
    expect(accepted.kind === 'plan' && accepted.plan.execution?.retryAt).toBe('2026-01-01T00:01:00.000Z');
  });
});

describe('useAccessChangePlan', () => {
  it('does not read while the actor is unknown, and keys by actor', async () => {
    const { wrapper } = context();
    renderHook(() => useAccessChangePlan({ actorId: null, planId: ID }), { wrapper });
    expect(getStatus).not.toHaveBeenCalled();
    expect(accessChangePlanKeys.detail('u1', ID)).not.toEqual(accessChangePlanKeys.detail('u2', ID));
  });

  it('returns a 403 / 404 as denied data that survives a later 5xx', async () => {
    getStatus.mockResolvedValue(wire(200, plan()));
    const { wrapper } = context();
    const { result } = renderHook(() => useAccessChangePlan({ actorId: 'u1', planId: ID }), { wrapper });
    await waitFor(() => expect(result.current.data?.kind).toBe('plan'));
    getStatus.mockResolvedValue(refusal(403, 'PAGE_NOT_GRANTED'));
    await act(async () => void (await result.current.refetch()));
    await waitFor(() => expect(result.current.data).toEqual({ kind: 'denied', status: 403, code: 'PAGE_NOT_GRANTED' }));
    getStatus.mockResolvedValue(refusal(503, 'IMPACT_BUSY'));
    const failed = await act(async () => result.current.refetch());
    expect(failed.isError).toBe(true);
    expect(failed.data?.kind).toBe('denied');
  });

  it('passes an AbortSignal and aborts on unmount', async () => {
    let signal: AbortSignal | undefined;
    getStatus.mockImplementation((_args: unknown, init: { init: { signal: AbortSignal } }) => {
      signal = init.init.signal;
      return new Promise(() => undefined);
    });
    const { wrapper } = context();
    const { unmount } = renderHook(() => useAccessChangePlan({ actorId: 'u1', planId: ID }), { wrapper });
    await waitFor(() => expect(signal).toBeDefined());
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it('polls every 5s only while in-progress and stops for evaluation-unavailable and completed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    getStatus.mockResolvedValue(wire(200, executing('in-progress', '2000-01-01T00:00:00.000Z')));
    const { wrapper } = context();
    renderHook(() => useAccessChangePlan({ actorId: 'u1', planId: ID }), { wrapper });
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5100)));
    expect(getStatus).toHaveBeenCalledTimes(2);
    getStatus.mockResolvedValue(wire(200, executing('evaluation-unavailable', '2000-01-01T00:00:00.000Z')));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5100)));
    expect(getStatus).toHaveBeenCalledTimes(3);
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(getStatus).toHaveBeenCalledTimes(3);
  });
});

describe('useAccessChangePlanRunner', () => {
  const reviewable = () => plan({ capabilities: { canReview: true, canApprove: false, canResume: false, canReject: true } });
  const strictRunner = () => {
    const { wrapper } = context();
    const strict = ({ children }: PropsWithChildren) => createElement(StrictMode, null, createElement(wrapper, null, children));
    return renderHook((props: { actorId: string }) => useAccessChangePlanRunner({ actorId: props.actorId, planId: ID }), {
      wrapper: strict,
      initialProps: { actorId: 'u1' },
    });
  };

  it('reviews once on arrival, even under StrictMode, and again after switching away and back', async () => {
    getStatus.mockResolvedValue(wire(200, reviewable()));
    postReview.mockResolvedValue(wire(200, REVIEW));
    const { result, rerender } = strictRunner();
    await waitFor(() => expect(result.current.review?.reviewId).toBe(REVIEW.reviewId));
    await act(async () => void (await result.current.status.refetch()));
    expect(postReview).toHaveBeenCalledTimes(1);

    rerender({ actorId: 'u2' });
    await waitFor(() => expect(postReview).toHaveBeenCalledTimes(2));
    rerender({ actorId: 'u1' });
    await waitFor(() => expect(postReview).toHaveBeenCalledTimes(3));
  });

  it('does not review on arrival when the reader may not, and blocks what it cannot send', async () => {
    getStatus.mockResolvedValue(wire(200, plan()));
    const { result } = strictRunner();
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    expect(postReview).not.toHaveBeenCalled();
    expect(await result.current.approve()).toEqual({ kind: 'blocked' });
    expect(await result.current.resend()).toEqual({ kind: 'blocked' });
    expect(postApprove).not.toHaveBeenCalled();
  });

  it('approves with the id and digest of a re-taken review that says the same', async () => {
    getStatus.mockResolvedValue(wire(200, reviewable()));
    postReview
      .mockResolvedValueOnce(wire(200, REVIEW))
      .mockResolvedValue(wire(200, { ...REVIEW, reviewId: 'c'.repeat(24), digest: 'digest-2', validUntil: '2026-01-01T02:00:00.000Z' }));
    postApprove.mockResolvedValue(wire(200, completed()));
    const { result } = strictRunner();
    await waitFor(() => expect(result.current.review).not.toBeNull());
    await act(async () => void (await result.current.approve()));
    expect(postReview).toHaveBeenCalledTimes(2);
    expect(postApprove).toHaveBeenCalledTimes(1);
    expect(postApprove.mock.calls[0][0].json).toEqual({ digest: 'digest-2', reviewId: 'c'.repeat(24), acknowledgements: ['scope-expands'] });
  });

  it('sends one review and one approval for a double call', async () => {
    getStatus.mockResolvedValue(wire(200, reviewable()));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValue(wire(200, completed()));
    const { result } = strictRunner();
    await waitFor(() => expect(result.current.review).not.toBeNull());
    await act(async () => void (await Promise.all([result.current.approve(), result.current.approve()])));
    expect(postReview).toHaveBeenCalledTimes(2);
    expect(postApprove).toHaveBeenCalledTimes(1);
  });

  it('sends no approval when the actor changes while the review is re-taken', async () => {
    getStatus.mockResolvedValue(wire(200, reviewable()));
    let release: (value: unknown) => void = () => undefined;
    postReview.mockResolvedValueOnce(wire(200, REVIEW)).mockReturnValueOnce(new Promise((r) => (release = r)));
    postReview.mockResolvedValue(wire(200, REVIEW));
    const { result, rerender } = strictRunner();
    await waitFor(() => expect(result.current.review).not.toBeNull());
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.approve();
    });
    await waitFor(() => expect(postReview).toHaveBeenCalledTimes(2));
    rerender({ actorId: 'u2' });
    await act(async () => {
      release(wire(200, REVIEW));
      await pending;
    });
    expect(postApprove).not.toHaveBeenCalled();
  });

  it('blocks while the actor is null and while the status is denied', async () => {
    const { wrapper } = context();
    const nullActor = runner(wrapper, null);
    expect(await nullActor.result.current.requestReview()).toEqual({ kind: 'blocked' });
    expect(await nullActor.result.current.resume()).toEqual({ kind: 'blocked' });
    getStatus.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    const denied = runner(context().wrapper);
    await waitFor(() => expect(denied.result.current.status.data?.kind).toBe('denied'));
    expect(await denied.result.current.reject()).toEqual({ kind: 'blocked' });
    expect(postReject).not.toHaveBeenCalled();
  });

  it('holds a review per call, sends exactly review ids and acknowledgements, and re-reads without caching the answer', async () => {
    getStatus.mockResolvedValue(wire(200, plan({ capabilities: { canReview: false, canApprove: true, canResume: false, canReject: true } })));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValue(wire(200, completed()));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    expect(postReview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.review?.reviewId).toBe(REVIEW.reviewId));
    const before = getStatus.mock.calls.length;
    await act(async () => void (await result.current.approve()));
    expect(postApprove.mock.calls[0][0].json).toEqual({ digest: 'digest-1', reviewId: REVIEW.reviewId, acknowledgements: ['scope-expands'] });
    expect(getStatus.mock.calls.length).toBeGreaterThan(before);
    expect(result.current.status.data).toMatchObject({ kind: 'plan', plan: { state: 'proposed' } });
  });

  it('keeps the same body for a resend after an unknown answer, and drops it on a plan answer', async () => {
    getStatus.mockResolvedValue(wire(200, plan()));
    postResume.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(wire(200, completed()));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.resume()));
    expect(result.current.heldSend).toEqual({ op: 'resume', body: {} });
    expect(result.current.lastResult).toMatchObject({ op: 'resume', outcome: { kind: 'unknown', reason: 'transport' } });
    await act(async () => void (await result.current.resend()));
    expect(postResume).toHaveBeenCalledTimes(2);
    expect(postResume.mock.calls[1][0].json).toEqual({});
    expect(result.current.heldSend).toBeNull();
    expect(result.current.lastResult).toBeNull();
  });

  it('records a refusal with its operation and code, and drops the review on REVIEW_STALE', async () => {
    getStatus.mockResolvedValue(wire(200, plan({ capabilities: { canReview: false, canApprove: true, canResume: false, canReject: true } })));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValue(refusal(409, 'REVIEW_STALE'));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    await act(async () => void (await result.current.approve()));
    expect(result.current.review).toBeNull();
    expect(result.current.lastResult).toMatchObject({ op: 'approve', outcome: { kind: 'refused', status: 409, code: 'REVIEW_STALE' } });
  });

  it('keeps the review after IMPACT_BUSY so the same review can be approved again', async () => {
    getStatus.mockResolvedValue(wire(200, plan()));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValue(refusal(503, 'IMPACT_BUSY'));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    await act(async () => void (await result.current.approve()));
    expect(result.current.review?.reviewId).toBe(REVIEW.reviewId);
    expect(result.current.lastResult?.outcome).toMatchObject({ code: 'IMPACT_BUSY' });
  });

  it('drops held values when the actor changes and ignores a late answer for the earlier actor', async () => {
    getStatus.mockResolvedValue(wire(200, plan()));
    postReview.mockResolvedValue(wire(200, REVIEW));
    let release: (value: unknown) => void = () => undefined;
    postApprove.mockReturnValue(new Promise((r) => (release = r)));
    const { client, wrapper } = context();
    const { result, rerender } = runner(wrapper, 'A');
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    expect(result.current.review).not.toBeNull();
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.approve();
    });
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(1));
    rerender({ actorId: 'B' });
    expect(result.current.review).toBeNull();
    const reads = getStatus.mock.calls.length;
    const setData = vi.spyOn(client, 'setQueryData');
    await act(async () => {
      release(wire(409, { error: { code: 'REVIEW_STALE', message: '' } }));
      await pending;
    });
    expect(result.current.lastResult).toBeNull();
    expect(getStatus.mock.calls.length).toBe(reads);
    expect(setData).not.toHaveBeenCalled();
  });

  describe('the link-claim warning of an approval', () => {
    const DIGEST = '1'.repeat(64);
    const warning = (over: Record<string, unknown> = {}) =>
      refusal(409, 'DESTRUCTIVE_CONFIRMATION_REQUIRED', {
        reason: 'link-claims-retired',
        digest: DIGEST,
        linkClaimantCount: 2,
        linkShareRevoked: false,
        ...over,
      });
    const reviewed = async (actorId = 'u1') => {
      getStatus.mockResolvedValue(wire(200, plan({ capabilities: { canReview: false, canApprove: true, canResume: false, canReject: true } })));
      postReview.mockResolvedValue(wire(200, REVIEW));
      const { wrapper } = context();
      const hook = runner(wrapper, actorId);
      await waitFor(() => expect(hook.result.current.status.data?.kind).toBe('plan'));
      await act(async () => void (await hook.result.current.requestReview()));
      return hook;
    };

    it('keeps a complete warning with its review, sends the digest back with the same body, and forgets it on cancel', async () => {
      postApprove.mockResolvedValueOnce(warning());
      const { result } = await reviewed();
      await act(async () => void (await result.current.approve()));
      expect(result.current.review?.reviewId).toBe(REVIEW.reviewId);
      expect(result.current.linkClaimConfirmation).toEqual({ reason: 'link-claims-retired', digest: DIGEST, linkClaimantCount: 2, linkShareRevoked: false });
      expect(result.current.heldSend).toBeNull();

      act(() => result.current.dismissLinkClaimConfirmation());
      expect(result.current.linkClaimConfirmation).toBeNull();
      expect(postApprove).toHaveBeenCalledTimes(1);

      postApprove.mockResolvedValueOnce(warning());
      await act(async () => void (await result.current.approve()));
      postApprove.mockResolvedValueOnce(wire(200, completed()));
      await act(async () => void (await result.current.confirmLinkClaims(DIGEST)));
      expect(postApprove.mock.calls[2][0].json).toEqual({
        digest: 'digest-1',
        reviewId: REVIEW.reviewId,
        acknowledgements: ['scope-expands'],
        linkClaimConfirmationDigest: DIGEST,
      });
      expect(result.current.linkClaimConfirmation).toBeNull();
    });

    it('does not read a warning that lost a field as one, and shows it as an ordinary refusal', async () => {
      postApprove.mockResolvedValueOnce(warning({ linkClaimantCount: undefined }));
      const { result } = await reviewed();
      await act(async () => void (await result.current.approve()));
      expect(result.current.linkClaimConfirmation).toBeNull();
      expect(result.current.lastResult).toMatchObject({ op: 'approve', outcome: { kind: 'refused', code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED' } });
      expect(result.current.heldSend).toBeNull();
    });

    it('drops the warning when another review is asked for or the actor changes', async () => {
      postApprove.mockResolvedValue(warning());
      const { result, rerender } = await reviewed('A');
      await act(async () => void (await result.current.approve()));
      expect(result.current.linkClaimConfirmation).not.toBeNull();
      await act(async () => void (await result.current.requestReview()));
      expect(result.current.linkClaimConfirmation).toBeNull();

      await act(async () => void (await result.current.approve()));
      expect(result.current.linkClaimConfirmation).not.toBeNull();
      rerender({ actorId: 'B' });
      expect(result.current.linkClaimConfirmation).toBeNull();
    });
  });

  it('rejects with the status digest and no held review', async () => {
    getStatus.mockResolvedValue(wire(200, plan({ capabilities: { canReview: false, canApprove: false, canResume: false, canReject: true } })));
    postReject.mockResolvedValue(wire(200, { planId: ID, state: 'rejected' }));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.reject()));
    expect(postReject.mock.calls[0][0].json).toEqual({ digest: 'digest-1' });
  });

  describe('applied observation', () => {
    const spy = (client: QueryClient) => vi.spyOn(client, 'invalidateQueries');
    const keys = (calls: ReturnType<typeof spy>) => calls.mock.calls.map((call) => JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey));

    it.each(['applied', 'applied-then-superseded'])('invalidates page, Role and audit families once for %s, even if already completed', async (outcome) => {
      getStatus.mockResolvedValue(wire(200, completed(outcome)));
      const { client, wrapper } = context();
      const calls = spy(client);
      const { result } = runner(wrapper);
      await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
      await waitFor(() => expect(keys(calls)).toContain(JSON.stringify(adminRoleKeys.all)));
      expect(keys(calls)).toContain(JSON.stringify([...adminAccessKeys.all, 'audit']));
      expect(keys(calls)).toContain(JSON.stringify(myRolesKeys.all));
      const count = calls.mock.calls.length;
      await act(async () => void (await result.current.status.refetch()));
      expect(keys(calls).filter((k) => k === JSON.stringify(adminRoleKeys.all))).toHaveLength(1);
      expect(calls.mock.calls.length).toBeGreaterThanOrEqual(count);
    });

    it('does not invalidate for a 200 that failed or a pending plan', async () => {
      getStatus.mockResolvedValue(
        wire(
          200,
          plan({
            state: 'failed',
            execution: { outcome: 'failed', pendingReason: null, failureCode: 'plan-stale', operationFailureCode: null, retryAt: null },
          }),
        ),
      );
      const { client, wrapper } = context();
      const calls = spy(client);
      const { result } = runner(wrapper);
      await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
      expect(keys(calls)).not.toContain(JSON.stringify(adminRoleKeys.all));
    });
  });
});

const APPROVER = { capabilities: { canReview: false, canApprove: true, canResume: false, canReject: true } };
const keyJson = (key: unknown) => JSON.stringify(key);
const invalidatedKeys = (calls: { mock: { calls: unknown[][] } }) => calls.mock.calls.map((call) => keyJson((call[0] as { queryKey?: unknown })?.queryKey));
const countOf = (calls: { mock: { calls: unknown[][] } }, key: unknown) => invalidatedKeys(calls).filter((k) => k === keyJson(key)).length;
const predicateCalls = (calls: { mock: { calls: unknown[][] } }) => calls.mock.calls.filter((call) => (call[0] as { predicate?: unknown })?.predicate).length;

describe('AC-04: applied observation and status reads', () => {
  it.each([
    ['a page-type plan', pageDetails],
    ['a Role-type plan', roleDetails],
    ['a plan without details', null],
  ])('invalidates every family once for %s, including filtered audit queries', async (_name, details) => {
    getStatus.mockResolvedValue(wire(200, completed('applied-then-superseded') && { ...completed('applied-then-superseded'), details }));
    const { client, wrapper } = context();
    client.setQueryData(adminAccessKeys.audit('cursor', 'role-1'), { items: [] });
    client.setQueryData(adminRoleKeys.list(), { items: [] });
    const calls = vi.spyOn(client, 'invalidateQueries');
    runner(wrapper);
    await waitFor(() => expect(countOf(calls, adminRoleKeys.all)).toBe(1));
    expect(countOf(calls, [...adminAccessKeys.all, 'audit'])).toBe(1);
    expect(countOf(calls, myRolesKeys.all)).toBe(1);
    expect(predicateCalls(calls)).toBeGreaterThan(0);
    expect(client.getQueryState(adminAccessKeys.audit('cursor', 'role-1'))?.isInvalidated).toBe(true);
  });

  it('invalidates exactly once when approve is lost and the following GET reports completed', async () => {
    let served = plan(APPROVER);
    getStatus.mockImplementation(async () => wire(200, served));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockRejectedValue(new Error('network'));
    const { client, wrapper } = context();
    const calls = vi.spyOn(client, 'invalidateQueries');
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    expect(countOf(calls, adminRoleKeys.all)).toBe(0);
    served = completed();
    await act(async () => void (await result.current.approve()));
    await waitFor(() => expect(countOf(calls, adminRoleKeys.all)).toBe(1));
    await act(async () => void (await result.current.status.refetch()));
    expect(countOf(calls, adminRoleKeys.all)).toBe(1);
  });

  it('invalidates a warm Role list when a later mount reads completed after leaving a pending plan', async () => {
    getStatus.mockResolvedValueOnce(wire(200, executing('evaluation-unavailable')));
    const { client, wrapper } = context();
    client.setQueryDefaults(adminRoleKeys.all, { staleTime: 60_000 });
    client.setQueryData(adminRoleKeys.list(), { items: [] });
    const first = runner(wrapper);
    await waitFor(() => expect(first.result.current.status.data?.kind).toBe('plan'));
    first.unmount();
    expect(client.getQueryState(adminRoleKeys.list())?.isInvalidated).toBe(false);
    getStatus.mockResolvedValue(wire(200, completed()));
    const second = runner(wrapper);
    await waitFor(() => expect(second.result.current.status.data?.kind).toBe('plan'));
    await waitFor(() => expect(client.getQueryState(adminRoleKeys.list())?.isInvalidated).toBe(true));
  });

  it('sends a new GET when the same QueryClient mounts again within 60 seconds', async () => {
    getStatus.mockResolvedValueOnce(wire(200, executing('evaluation-unavailable')));
    const { client, wrapper } = context();
    const calls = vi.spyOn(client, 'invalidateQueries');
    const first = runner(wrapper);
    await waitFor(() => expect(first.result.current.status.data?.kind).toBe('plan'));
    first.unmount();
    getStatus.mockResolvedValue(wire(200, completed()));
    runner(wrapper);
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(countOf(calls, adminRoleKeys.all)).toBe(1));
  });

  it('aborts an in-flight GET on unmount and sends a new one on the next mount', async () => {
    const signals: AbortSignal[] = [];
    getStatus.mockImplementationOnce((_args: unknown, init: { init: { signal: AbortSignal } }) => {
      signals.push(init.init.signal);
      return new Promise(() => undefined);
    });
    const { wrapper } = context();
    const first = runner(wrapper);
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
    first.unmount();
    expect(signals[0].aborted).toBe(true);
    getStatus.mockResolvedValue(wire(200, plan()));
    const second = runner(wrapper);
    await waitFor(() => expect(second.result.current.status.data?.kind).toBe('plan'));
    expect(getStatus).toHaveBeenCalledTimes(2);
  });
});

describe('AC-05: recovery', () => {
  it('asks for a new review after REVIEW_STALE and holds the new reviewId', async () => {
    getStatus.mockResolvedValue(wire(200, plan(APPROVER)));
    const fresh = { ...REVIEW, reviewId: 'c'.repeat(24) };
    postReview.mockResolvedValueOnce(wire(200, REVIEW)).mockResolvedValueOnce(wire(200, REVIEW)).mockResolvedValue(wire(200, fresh));
    postApprove.mockResolvedValue(refusal(409, 'REVIEW_STALE'));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    await act(async () => void (await result.current.approve()));
    expect(result.current.review).toBeNull();
    await act(async () => void (await result.current.requestReview()));
    expect(result.current.review?.reviewId).toBe(fresh.reviewId);
    expect(postReview).toHaveBeenCalledTimes(3);
  });

  it('approves again with the same reviewId after IMPACT_INCOMPLETE', async () => {
    getStatus.mockResolvedValue(wire(200, plan(APPROVER)));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValueOnce(refusal(409, 'IMPACT_INCOMPLETE')).mockResolvedValueOnce(wire(200, completed()));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    await act(async () => void (await result.current.approve()));
    expect(result.current.review?.reviewId).toBe(REVIEW.reviewId);
    await act(async () => void (await result.current.approve()));
    expect(postApprove.mock.calls[1][0].json).toEqual(postApprove.mock.calls[0][0].json);
    expect(postApprove).toHaveBeenCalledTimes(2);
  });

  it.each(['approve', 'resume'] as const)('does not write a 2xx %s answer to the status cache and re-reads once', async (op) => {
    getStatus.mockResolvedValue(wire(200, plan(APPROVER)));
    postReview.mockResolvedValue(wire(200, REVIEW));
    postApprove.mockResolvedValue(wire(200, completed()));
    postResume.mockResolvedValue(wire(200, completed()));
    const { client, wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.requestReview()));
    const before = getStatus.mock.calls.length;
    const setData = vi.spyOn(client, 'setQueryData');
    await act(async () => void (op === 'approve' ? await result.current.approve() : await result.current.resume()));
    expect(setData).not.toHaveBeenCalled();
    expect(getStatus.mock.calls.length).toBeGreaterThan(before);
    expect(result.current.status.data).toMatchObject({ plan: { state: 'proposed' } });
  });

  const badPlan = plan({ execution: { outcome: 'failed', pendingReason: null, failureCode: 'bogus', operationFailureCode: null, retryAt: null } });
  it.each([
    ['IMPACT_BUSY', refusal(503, 'IMPACT_BUSY'), { kind: 'refused', status: 503, code: 'IMPACT_BUSY' }],
    ['RATE_LIMITED', refusal(429, 'RATE_LIMITED'), { kind: 'refused', status: 429, code: 'RATE_LIMITED' }],
    ['an unknown code', refusal(400, 'SOMETHING_NEW'), { kind: 'refused', status: 400, code: 'SOMETHING_NEW' }],
    ['a schema mismatch', wire(200, { nope: 1 }), { kind: 'unknown', reason: 'schema' }],
    ['an unknown failureCode', wire(200, badPlan), { kind: 'unknown', reason: 'schema' }],
  ])('puts %s in lastResult and clears it on the next send', async (_name, answer, outcome) => {
    getStatus.mockResolvedValue(wire(200, plan({ capabilities: { canReview: false, canApprove: false, canResume: true, canReject: false } })));
    postResume.mockResolvedValueOnce(answer).mockResolvedValueOnce(wire(200, completed()));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    await act(async () => void (await result.current.resume()));
    expect(result.current.lastResult).toMatchObject({ op: 'resume', outcome });
    await act(async () => void (await result.current.resume()));
    expect(result.current.lastResult).toBeNull();
  });

  it.each([
    ['a malformed reviewId', { ...REVIEW, reviewId: 'bad' }],
    ['an unknown acknowledgement id', { ...REVIEW, requiredAcknowledgements: ['made-up'] }],
  ])('treats a review answer with %s as unknown and holds nothing', async (_name, body) => {
    getStatus.mockResolvedValue(wire(200, plan(APPROVER)));
    postReview.mockResolvedValue(wire(200, body));
    const { wrapper } = context();
    const { result } = runner(wrapper);
    await waitFor(() => expect(result.current.status.data?.kind).toBe('plan'));
    let answer: unknown;
    await act(async () => void (answer = await result.current.requestReview()));
    expect(answer).toEqual({ kind: 'unknown', reason: 'schema' });
    expect(result.current.review).toBeNull();
    expect(result.current.reviewDisplay).toBeNull();
    expect(result.current.lastResult).toMatchObject({ op: 'review', outcome: { kind: 'unknown', reason: 'schema' } });
  });
});

describe('AC-06: tracking', () => {
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const track = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { wrapper } = context();
    renderHook(() => useAccessChangePlan({ actorId: 'u1', planId: ID }), { wrapper });
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
  };

  it.each([
    ['recovery-required', executing('recovery-required')],
    ['completed', completed()],
  ])('stops polling at %s', async (_name, stop) => {
    getStatus.mockResolvedValueOnce(wire(200, executing('in-progress'))).mockResolvedValue(wire(200, stop));
    await track();
    await advance(5100);
    expect(getStatus).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps polling at 5s when retryAt is already past on the client clock', async () => {
    getStatus.mockResolvedValue(wire(200, executing('in-progress', new Date(Date.now() + 1000).toISOString())));
    await track();
    vi.setSystemTime(Date.now() + 60_000);
    await advance(5100);
    expect(getStatus).toHaveBeenCalledTimes(2);
    await advance(5100);
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it('keeps the same interval after a 5xx read failure', async () => {
    getStatus
      .mockResolvedValueOnce(wire(200, executing('in-progress')))
      .mockResolvedValueOnce(refusal(503, 'IMPACT_BUSY'))
      .mockResolvedValue(wire(200, executing('in-progress')));
    await track();
    await advance(5100);
    expect(getStatus).toHaveBeenCalledTimes(2);
    await advance(2500);
    expect(getStatus).toHaveBeenCalledTimes(2);
    await advance(2700);
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it.each([403, 404])('stops polling when the read is denied with %i', async (status) => {
    getStatus.mockResolvedValueOnce(wire(200, executing('in-progress'))).mockResolvedValue(refusal(status, 'NOT_FOUND'));
    await track();
    await advance(5100);
    expect(getStatus).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('does not poll while the document is hidden', async () => {
    getStatus.mockResolvedValue(wire(200, executing('in-progress')));
    await track();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    try {
      await advance(30_000);
      expect(getStatus).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });
});

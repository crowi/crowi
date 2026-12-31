import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSummary, getPolicy, putPolicy, deletePolicy, getLinkKey, getClaimants } = vi.hoisted(() => ({
  getSummary: vi.fn(),
  getPolicy: vi.fn(),
  putPolicy: vi.fn(),
  deletePolicy: vi.fn(),
  getLinkKey: vi.fn(),
  getClaimants: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: {
    pages: {
      ':pageId': {
        access: {
          summary: { $get: getSummary },
          policy: { $get: getPolicy, $put: putPolicy, $delete: deletePolicy },
          'link-share': { $get: getLinkKey, claims: { $get: getClaimants } },
        },
      },
    },
  },
}));

import { getPageAccessOperationStore } from './page-access-operation-store';
import { pageAccessKeys, userPageKeys } from './page-query-keys';
import { invalidateAfterPageAccessChange, sendHeldPageAccessOperation, usePageAccessCycle, usePageAccessOperationRunner } from './use-page-access';
import { usePageLinkClaimants, usePageLinkShareKey } from './use-page-link-share';

const wire = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const SUCCESS = { operationId: 'op1', outcome: 'applied', action: 'put', policyId: 'p1', policyRevision: 'r1' };
const PENDING = { operationId: 'op1', outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' };
const MODEL_MANAGER = {
  authorityMode: 'model',
  effectiveLevel: 'manage',
  canManage: true,
  policyState: 'inherited',
  inheritedFrom: { kind: 'root', path: null },
  linkClaimantEnabled: false,
  ownPolicyAllowed: true,
};
const POLICY = {
  policyState: 'inherited',
  policyId: 'a'.repeat(24),
  headRevision: 'b'.repeat(24),
  authorizationEpoch: 1,
  bindings: [{ principalType: 'role', principalId: 'c'.repeat(24), level: 'manage' }],
  everyoneRoleId: 'c'.repeat(24),
  expectedRevision: null,
  inheritedPolicy: null,
  ownPolicyAllowed: true,
};
const PUT_BODY = { expectedRevision: null, expectedInheritedSource: { policyId: 'a'.repeat(24), headRevision: 'b'.repeat(24) }, bindings: [] };

function context() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return { client, wrapper };
}

const runnerFor = (wrapper: ReturnType<typeof context>['wrapper'], actorId = 'u1', pageId = 'page1') =>
  renderHook(() => usePageAccessOperationRunner({ actorId, pageId, pagePath: '/docs' }), { wrapper });

beforeEach(() => {
  for (const fn of [getSummary, getPolicy, putPolicy, deletePolicy, getLinkKey, getClaimants]) fn.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('Q-2/Q-4 の 200/202/busy/通信不明/5xx、同一再送 body/key、非楽観更新、別 actor/page の分離、未確定中の新保存禁止、busy の operationId を entry の identity にしない', () => {
  it('lets a 200 go, holds 202 / busy / no answer / 5xx, and resends exactly the held key and body', async () => {
    const { client, wrapper } = context();
    const { result } = runnerFor(wrapper);
    const setData = vi.spyOn(client, 'setQueryData');

    putPolicy.mockResolvedValueOnce(wire(202, PENDING));
    let sent: Awaited<ReturnType<typeof result.current.run>> | null = null;
    await act(async () => {
      sent = await result.current.run({ method: 'put', body: PUT_BODY });
    });
    expect(sent).toMatchObject({ kind: 'sent', outcome: { kind: 'pending' } });
    expect(result.current.held).toHaveLength(1);
    const key = result.current.held[0].key;
    expect(putPolicy.mock.calls[0][0]).toEqual({ param: { pageId: 'page1' }, header: { 'idempotency-key': key, prefer: 'respond-async' }, json: PUT_BODY });

    // A new save is refused while one is held.
    await act(async () => {
      expect(await result.current.run({ method: 'put', body: { ...PUT_BODY, bindings: [] } })).toEqual({ kind: 'blocked' });
    });
    expect(putPolicy).toHaveBeenCalledTimes(1);

    // busy names another operation: the entry keeps its own key.
    putPolicy.mockResolvedValueOnce(wire(409, { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'x', operationId: 'other-op' } }));
    await act(async () => {
      await result.current.recheck(key);
    });
    expect(result.current.held.map((entry) => entry.key)).toEqual([key]);

    for (const answer of [() => Promise.reject(new Error('offline')), () => Promise.resolve(wire(503, {}))]) {
      putPolicy.mockImplementationOnce(answer);
      await act(async () => {
        await result.current.recheck(key);
      });
      expect(result.current.held).toHaveLength(1);
    }
    // No optimistic write happened on any of these.
    expect(setData).not.toHaveBeenCalled();

    putPolicy.mockResolvedValueOnce(wire(200, SUCCESS));
    await act(async () => {
      await result.current.recheck(key);
    });
    expect(result.current.held).toHaveLength(0);
    for (const call of putPolicy.mock.calls)
      expect(call[0]).toEqual({ param: { pageId: 'page1' }, header: { 'idempotency-key': key, prefer: 'respond-async' }, json: PUT_BODY });
  });

  it('shows and resends a held request only to its own actor and Page', async () => {
    const { wrapper } = context();
    putPolicy.mockResolvedValueOnce(wire(202, PENDING));
    const alice = runnerFor(wrapper, 'alice', 'page1');
    await act(async () => {
      await alice.result.current.run({ method: 'put', body: PUT_BODY });
    });
    const bob = runnerFor(wrapper, 'bob', 'page1');
    const otherPage = runnerFor(wrapper, 'alice', 'page2');
    expect(bob.result.current.held).toEqual([]);
    expect(otherPage.result.current.held).toEqual([]);
    const key = alice.result.current.held[0].key;
    await act(async () => {
      expect(await bob.result.current.recheck(key)).toBeNull();
    });
    expect(putPolicy).toHaveBeenCalledTimes(1);
    // Another Page of the same actor is not blocked.
    putPolicy.mockResolvedValueOnce(wire(200, SUCCESS));
    await act(async () => {
      expect(await otherPage.result.current.run({ method: 'put', body: PUT_BODY })).toMatchObject({ kind: 'sent' });
    });
  });
});

describe('Q-4: 送信中/pending/不明に unmount→remount し同じ key/body を再送、閉鎖中の成功も store を確定して Q-1 を実行', () => {
  it('keeps the request across unmount and remount, and settles a success that arrives with nothing mounted', async () => {
    const { client, wrapper } = context();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const slow = deferred<ReturnType<typeof wire>>();
    putPolicy.mockReturnValueOnce(slow.promise);
    const first = runnerFor(wrapper);
    let running: Promise<unknown> = Promise.resolve();
    act(() => {
      running = first.result.current.run({ method: 'put', body: PUT_BODY });
    });
    await waitFor(() => expect(first.result.current.held[0]?.inFlight).toBe(true));
    const key = first.result.current.held[0].key;
    first.unmount();

    // Answered while closed: the store settles it and re-reads what changed.
    slow.resolve(wire(200, SUCCESS));
    await act(async () => {
      await running;
    });
    expect(getPageAccessOperationStore(client).get(key)).toBeUndefined();
    expect(invalidate.mock.calls.some((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(pageAccessKeys.all))).toBe(true);

    // Pending, then unknown, survive a remount and resend under the same key.
    putPolicy.mockResolvedValueOnce(wire(202, PENDING));
    const second = runnerFor(wrapper);
    await act(async () => {
      await second.result.current.run({ method: 'put', body: PUT_BODY });
    });
    const heldKey = second.result.current.held[0].key;
    second.unmount();
    const third = runnerFor(wrapper);
    expect(third.result.current.held.map((entry) => entry.key)).toEqual([heldKey]);
    putPolicy.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await third.result.current.recheck(heldKey);
    });
    third.unmount();
    const fourth = runnerFor(wrapper);
    putPolicy.mockResolvedValueOnce(wire(200, SUCCESS));
    await act(async () => {
      await fourth.result.current.recheck(heldKey);
    });
    expect(putPolicy.mock.calls.slice(-3).map((call) => call[0].header['idempotency-key'])).toEqual([heldKey, heldKey, heldKey]);
    expect(fourth.result.current.held).toEqual([]);
  });
});

describe('Q-1: PUT/DELETE の成功で複数 user の pagesDetail/pagesInfinite/subpagesDetail/subpagesInfinite を無効化し、active 一覧を再取得して失効行を除去。pending/不明では成功処理なし', () => {
  it('re-reads every user page list on a success, and nothing on pending or no answer', async () => {
    const { client, wrapper } = context();
    const keys = [
      userPageKeys.pagesDetail('alice', { page: 1 } as never),
      userPageKeys.pagesInfinite('bob', 20),
      userPageKeys.subpagesDetail('alice', { page: 1 } as never),
      userPageKeys.subpagesInfinite('carol', 20),
    ];
    for (const key of keys) client.setQueryData(key, { rows: ['kept', 'revoked'] });
    // One list is mounted: it is fetched again and the row the change hid disappears.
    let listRows = ['kept', 'revoked'];
    const list = renderHook(() => useQuery({ queryKey: userPageKeys.pagesDetail('dave', { page: 1 } as never), queryFn: async () => ({ rows: listRows }) }), {
      wrapper,
    });
    await waitFor(() => expect(list.result.current.data?.rows).toEqual(['kept', 'revoked']));

    const { result } = runnerFor(wrapper);
    for (const answer of [wire(202, PENDING)]) {
      putPolicy.mockResolvedValueOnce(answer);
      await act(async () => {
        await result.current.run({ method: 'put', body: PUT_BODY });
      });
    }
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    putPolicy.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await result.current.recheck(result.current.held[0].key);
    });
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    listRows = ['kept'];
    deletePolicy.mockResolvedValueOnce(wire(200, { ...SUCCESS, action: 'delete' }));
    const removal = runnerFor(wrapper, 'u1', 'page-removal');
    await act(async () => {
      await removal.result.current.run({
        method: 'delete',
        body: { expectedRevision: 'd'.repeat(24), expectedInheritedSource: PUT_BODY.expectedInheritedSource },
      });
    });
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    await waitFor(() => expect(list.result.current.data?.rows).toEqual(['kept']));
  });
});

describe('Q-3: fresh cache と staleTime=60秒でも再 open は summary→policy を再取得、前 cycle の遅延応答や banner 用 query の cache を ready に使わない', () => {
  it('fetches summary then policy on every open, and ignores a late answer and a cached summary', async () => {
    const { client, wrapper } = context();
    // The banner cached a summary that says the actor can manage — the cycle never uses it.
    client.setQueryData(pageAccessKeys.summary('page1'), { ...MODEL_MANAGER, canManage: false });
    getSummary.mockResolvedValue(wire(200, MODEL_MANAGER));
    getPolicy.mockResolvedValue(wire(200, POLICY));
    const { result, rerender } = renderHook(({ open }) => usePageAccessCycle('page1', open), { wrapper, initialProps: { open: true } });
    expect(result.current.cycle.status).toBe('loading');
    await waitFor(() => expect(result.current.cycle.status).toBe('ready'));
    expect(getSummary).toHaveBeenCalledTimes(1);
    expect(getPolicy).toHaveBeenCalledTimes(1);

    rerender({ open: false });
    expect(result.current.cycle.status).toBe('idle');
    // A slow summary on the next open: the previous cycle's ready state is not reused while it loads.
    const slow = deferred<ReturnType<typeof wire>>();
    getSummary.mockReturnValueOnce(slow.promise);
    rerender({ open: true });
    expect(result.current.cycle.status).toBe('loading');
    // Closed again before that answer: the late answer must not make the next cycle ready.
    rerender({ open: false });
    const next = deferred<ReturnType<typeof wire>>();
    getSummary.mockReturnValueOnce(next.promise);
    rerender({ open: true });
    await act(async () => {
      slow.resolve(wire(200, MODEL_MANAGER));
    });
    expect(result.current.cycle.status).toBe('loading');
    await act(async () => {
      next.resolve(wire(200, MODEL_MANAGER));
    });
    await waitFor(() => expect(result.current.cycle.status).toBe('ready'));
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(getPolicy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('Q-4: pending with marker → summary 404 → resend still possible。不明/5xx、summary legacy/canManage:false、app-info 失敗でも保持 mode と同じ actor/pageId/key/body で再送。実 legacy server の POLICY_MODEL_REQUIRED は終端として解放', () => {
  it('resends the held request whatever the summary or app-info say now, and lets it go on a legacy refusal', async () => {
    const { client, wrapper } = context();
    putPolicy.mockResolvedValueOnce(wire(202, PENDING));
    const { result } = runnerFor(wrapper);
    await act(async () => {
      await result.current.run({ method: 'put', body: PUT_BODY });
    });
    const held = result.current.held[0];
    expect(held.authorityMode).toBe('model');

    // The summary is 404 now (the marker hides the Page), later legacy, later not a manager: none of it gates a resend.
    getSummary.mockResolvedValueOnce(wire(404, { error: { code: 'PAGE_NOT_FOUND' } }));
    const cycle = renderHook(() => usePageAccessCycle('page1', true), { wrapper });
    await waitFor(() => expect(cycle.result.current.cycle.status).toBe('error'));
    for (const answer of [wire(503, {}), wire(202, PENDING)]) {
      putPolicy.mockResolvedValueOnce(answer);
      await act(async () => {
        await sendHeldPageAccessOperation(client, held.key);
      });
      expect(getPageAccessOperationStore(client).get(held.key)).toBeDefined();
    }
    putPolicy.mockResolvedValueOnce(wire(409, { error: { code: 'POLICY_MODEL_REQUIRED', message: 'x' } }));
    await act(async () => {
      await result.current.recheck(held.key);
    });
    expect(getPageAccessOperationStore(client).get(held.key)).toBeUndefined();
    for (const call of putPolicy.mock.calls)
      expect(call[0]).toEqual({ param: { pageId: 'page1' }, header: { 'idempotency-key': held.key, prefer: 'respond-async' }, json: PUT_BODY });
  });
});

describe('the share key and the claimant list after a change of policy', () => {
  const CLAIMANTS = { claimantCount: 1, claimants: [{ userId: 'u2', username: 'ken', name: 'Ken' }], claimantsTruncated: false };

  it('empties both while they are read again and after a read that fails, and holds the new key once it is read', async () => {
    getLinkKey.mockResolvedValueOnce(wire(200, { accessKey: 'old-key' }));
    getClaimants.mockResolvedValueOnce(wire(200, CLAIMANTS));
    const { client, wrapper } = context();
    const { result } = renderHook(() => ({ key: usePageLinkShareKey('page1'), claimants: usePageLinkClaimants('page1') }), { wrapper });
    await waitFor(() => expect(result.current.key.data).toBe('old-key'));
    await waitFor(() => expect(result.current.claimants.data).toEqual(CLAIMANTS));

    // The read after the change waits, then fails: neither the key nor the list of before is ever offered meanwhile.
    const pending = deferred<ReturnType<typeof wire>>();
    getLinkKey.mockReturnValueOnce(pending.promise);
    getClaimants.mockResolvedValueOnce(wire(500, {}));
    act(() => invalidateAfterPageAccessChange(client));
    await waitFor(() => expect(getLinkKey).toHaveBeenCalledTimes(2));
    expect(result.current.key.data).toBeUndefined();
    await waitFor(() => expect(result.current.claimants.isError).toBe(true));
    expect(result.current.claimants.data).toBeUndefined();

    await act(async () => pending.resolve(wire(500, {})));
    await waitFor(() => expect(client.getQueryState(['page-link-share', 'key', 'page1'])?.status).toBe('error'));
    expect(client.getQueryData(['page-link-share', 'key', 'page1'])).toBeUndefined();
    expect(result.current.key.data).toBeUndefined();

    getLinkKey.mockResolvedValueOnce(wire(200, { accessKey: 'new-key' }));
    await act(async () => void (await client.refetchQueries({ queryKey: ['page-link-share', 'key', 'page1'] })));
    await waitFor(() => expect(result.current.key.data).toBe('new-key'));
  });
});

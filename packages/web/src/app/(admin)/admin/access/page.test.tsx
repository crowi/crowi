import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The access page with its real hooks; only the typed API client is faked. */
const api = vi.hoisted(() => ({
  rootGet: vi.fn(),
  rootPut: vi.fn(),
  auditGet: vi.fn(),
  recoveryGet: vi.fn(),
  sweepPost: vi.fn(),
  repairGet: vi.fn(),
  repairResume: vi.fn(),
  calls: [] as string[],
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      access: {
        'root-policy': { $get: api.rootGet, $put: api.rootPut },
        audit: { $get: api.auditGet },
        recovery: {
          $get: api.recoveryGet,
          sweep: { $post: api.sweepPost },
          operations: { ':operationId': { $get: api.repairGet, resume: { $post: api.repairResume } } },
        },
      },
    },
  },
}));

import { m } from '@paraglide/messages.js';
import AdminAccessPage from './page';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const EVERYONE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const OWNER = 'feature-rbac-phase5-recovery-repair';
const category = (
  items: Record<string, unknown>[] = [],
  repairActions: Record<string, unknown>[] = [{ kind: 'add-manager', mode: 'maintenance', available: true }],
) => ({
  items: items.map((item) => ({ ...item, repairOwner: OWNER, repairAvailable: repairActions.some((action) => action.available), repairActions })),
  total: items.length,
  truncated: false,
});

let revision = '1'.repeat(24);

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AdminAccessPage />
    </QueryClientProvider>,
  );
  return client;
};

const putKey = (index: number) => (api.rootPut.mock.calls[index][0] as { header: { 'idempotency-key': string } }).header['idempotency-key'];
const putBody = (index: number) => (api.rootPut.mock.calls[index][0] as { json: Record<string, unknown> }).json;
const status = () => screen.getByTestId('admin-operation-status');

beforeEach(() => {
  for (const fn of [api.rootGet, api.rootPut, api.auditGet, api.recoveryGet, api.sweepPost, api.repairGet, api.repairResume]) fn.mockReset();
  api.calls.length = 0;
  revision = '1'.repeat(24);
  api.rootGet.mockImplementation(() => {
    api.calls.push('GET');
    return respond(200, {
      health: 'healthy',
      policyId: 'p'.repeat(24),
      headRevision: revision,
      authorizationEpoch: 3,
      bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'manage' }],
    });
  });
  api.auditGet.mockImplementation(() => respond(200, { items: [], next: null }));
  api.recoveryGet.mockImplementation(() =>
    respond(200, {
      categories: {
        'dangling-pointer': category(),
        'head-without-rows': category(),
        'manager-less': category([{ policyId: 'a'.repeat(24), anchorPageId: null, headRevision: 'b'.repeat(24) }]),
        'stale-marker': category(),
        'expired-operation': category(),
        'marker-value-diverged': category(),
        'recovery-required-operation': category(),
        'pending-creation': category(),
        'held-search-work': category(),
        'pointer-gate': category(),
        'malformed-marker-evidence': category(),
      },
      healthIssues: category([{ policyId: 'c'.repeat(24), headRevision: null, code: 'null-head' }]),
    }),
  );
});

afterEach(() => {
  cleanup();
});

describe('AdminAccessPage', () => {
  it('D-6 の health / revision、E-1 の確認 replay で root GET → 新 key 未確認 PUT → 新 key 確認 PUT、D-7 の責任先・修復ボタンなし、E-1 の202 / begin busy / 終端成功を hook から区別した表示', async () => {
    renderPage();
    const health = await screen.findByTestId('root-policy-health');
    expect(health).toHaveTextContent(m['admin.access.health_healthy']());
    expect(health).toHaveTextContent(revision);

    // Lower everyone: the first answer is a replayed refusal with no digest. The page reads the root again, asks again unconfirmed
    // under a new key, shows the reason it gets, and publishes the confirmation under yet another key.
    fireEvent.change(screen.getAllByLabelText(m['admin.access.level']())[0], { target: { value: 'read' } });
    api.rootPut
      .mockImplementationOnce(() => {
        api.calls.push('PUT');
        return respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm' } });
      })
      .mockImplementationOnce(() => {
        api.calls.push('PUT');
        return respond(409, {
          error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm', details: { digest: 'd'.repeat(64), reason: 'root-everyone-lowered' } },
        });
      })
      .mockImplementationOnce(() => {
        api.calls.push('PUT');
        return respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) });
      });
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    const dialog = await screen.findByRole('alertdialog', { name: m['admin.access.confirm_heading']() });
    expect(dialog).toHaveTextContent(m['admin.access.reason_root_everyone_lowered']());
    // (a refusal also refreshes the cached root in the background, so reads can repeat; their order is what matters)
    const order = api.calls.filter((call, i) => call !== api.calls[i - 1]);
    expect(order.slice(order.indexOf('PUT') - 1, order.indexOf('PUT') + 3)).toEqual(['GET', 'PUT', 'GET', 'PUT']);
    expect(putBody(0)).toEqual({ expectedRevision: revision, bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'read' }] });
    expect(putBody(1)).not.toHaveProperty('confirmDestructive');
    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.access.confirm_publish']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(putBody(2)).toMatchObject({ confirmDestructive: true, confirmationDigest: 'd'.repeat(64), confirmationReason: 'root-everyone-lowered' });
    expect(new Set([putKey(0), putKey(1), putKey(2)]).size).toBe(3);

    // Recovery: each row names the owner of its repair; there is no repair button.
    const recovery = await screen.findByRole('region', { name: m['admin.access.category_manager_less']() });
    expect(recovery).toHaveTextContent(m['admin.access.repair_owner']({ owner: OWNER }));
    expect(screen.getByRole('region', { name: m['admin.access.health_issues']() })).toHaveTextContent('null-head');
    expect(screen.queryByRole('button', { name: /修復|repair/i })).not.toBeInTheDocument();

    // A 202, then the same key still running, then its terminal success: three distinct displays, one key.
    api.rootPut
      .mockImplementationOnce(() => respond(202, { operationId: 'q'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }))
      .mockImplementationOnce(() =>
        respond(409, {
          error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'busy', operationId: 'q'.repeat(24), retryAt: '2026-09-30T00:00:30.000Z' },
        }),
      )
      .mockImplementationOnce(() =>
        respond(200, { operationId: 'q'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '3'.repeat(24) }),
      );
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_pending']({ operationId: 'q'.repeat(24) })));
    fireEvent.click(screen.getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_in_progress']({ operationId: 'q'.repeat(24) })));
    fireEvent.click(screen.getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(putKey(3)).toBe(putKey(4));
    expect(putKey(4)).toBe(putKey(5));
  });

  it('D-6 の編集は開始時の revision を保持し、編集中に他の管理者が保存した root を上書きせず stale として返す', async () => {
    const client = renderPage();
    const health = await screen.findByTestId('root-policy-health');
    const startedAt = revision;
    fireEvent.change(screen.getAllByLabelText(m['admin.access.level']())[0], { target: { value: 'edit' } });

    // Another administrator publishes meanwhile; the page reads the new head, and the edit in progress stays.
    revision = '2'.repeat(24);
    await client.refetchQueries();
    await waitFor(() => expect(health).toHaveTextContent(revision));
    expect(screen.getAllByLabelText(m['admin.access.level']())[0]).toHaveValue('edit');

    api.rootPut.mockImplementationOnce(() => respond(409, { error: { code: 'POLICY_REVISION_STALE', message: 'stale' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
    expect(putBody(0)).toEqual({ expectedRevision: startedAt, bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'edit' }] });

    // Discarding the edit shows the current root, and a save from there is published over the revision it shows.
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.discard_draft']() }));
    expect(screen.getAllByLabelText(m['admin.access.level']())[0]).toHaveValue('manage');
    api.rootPut.mockImplementationOnce(() =>
      respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '3'.repeat(24) }),
    );
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(2));
    expect(putBody(1)).toMatchObject({ expectedRevision: revision });
  });

  it('E-1 の状態確認で DESTRUCTIVE_CONFIRMATION_REQUIRED の code-only replay を受けると、root GET → 新 key 未確認 PUT で確認内容を取り直してダイアログを出し、さらに新 key で確認を送る', async () => {
    renderPage();
    await screen.findByTestId('root-policy-health');
    fireEvent.change(screen.getAllByLabelText(m['admin.access.level']())[0], { target: { value: 'read' } });

    // The first send gets no answer: its key is held.
    api.rootPut.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    api.rootPut
      .mockImplementationOnce(() => {
        api.calls.push('PUT');
        return respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm' } });
      })
      .mockImplementationOnce(() => {
        api.calls.push('PUT');
        return respond(409, {
          error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm', details: { digest: 'd'.repeat(64), reason: 'root-everyone-lowered' } },
        });
      })
      .mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
    api.calls.length = 0;
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    const dialog = await screen.findByRole('alertdialog', { name: m['admin.access.confirm_heading']() });
    expect(dialog).toHaveTextContent(m['admin.access.reason_root_everyone_lowered']());
    const order = api.calls.filter((call, i) => call !== api.calls[i - 1]);
    expect(order.slice(0, 3)).toEqual(['PUT', 'GET', 'PUT']);
    expect(putKey(1)).toBe(putKey(0));
    expect(putBody(2)).toEqual({ expectedRevision: revision, bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'read' }] });

    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.access.confirm_publish']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(putBody(3)).toMatchObject({ confirmDestructive: true, confirmationDigest: 'd'.repeat(64), confirmationReason: 'root-everyone-lowered' });
    expect(new Set([putKey(0), putKey(2), putKey(3)]).size).toBe(3);
  });

  describe('一覧→CLI案内→202/ID維持→義務再試行→保存結果、closed-unproven/partial文言、修復form無し/本文GET無し', () => {
    const REPAIR = 'r'.repeat(24);
    const PAGE = '9'.repeat(24);

    it("guides each row to its maintenance command, retries only a stored repair's notifications, and keeps the id until its result is final", async () => {
      api.recoveryGet.mockImplementation(() =>
        respond(200, {
          categories: {
            'dangling-pointer': category([{ pageId: PAGE, policyId: 'a'.repeat(24) }], [{ kind: 'repoint-page', mode: 'maintenance', available: true }]),
            'head-without-rows': category(),
            'manager-less': category(),
            'stale-marker': category(),
            'expired-operation': category(
              [{ operationId: REPAIR, kind: 'recovery-repair', code: 'lease-expired' }],
              [
                { kind: 'resume-repair', mode: 'maintenance', available: true, repairOperationId: REPAIR },
                { kind: 'retry-obligations', mode: 'online', available: true, repairOperationId: REPAIR },
              ],
            ),
            'marker-value-diverged': category(),
            'recovery-required-operation': category(),
            'pending-creation': category(),
            'held-search-work': category(),
            'pointer-gate': category(),
            'malformed-marker-evidence': category([{ pageId: PAGE, code: 'RESTORE_METADATA_REQUIRED' }], []),
          },
          healthIssues: category(),
        }),
      );
      renderPage();
      const dangling = await screen.findByRole('region', { name: m['admin.access.category_dangling_pointer']() });
      expect(dangling).toHaveTextContent('crowi-admin access-repair preview');
      expect(screen.getByRole('region', { name: m['admin.access.category_malformed_marker_evidence']() })).toHaveTextContent(
        m['admin.access.repair_restore_metadata'](),
      );
      const expired = screen.getByRole('region', { name: m['admin.access.category_expired_operation']() });
      expect(expired).toHaveTextContent(`crowi-admin access-repair resume --operation-id ${REPAIR} --maintenance --confirm-quiesced`);

      // The retry posts the empty body for this id: 202 keeps the id and says the maintenance run is needed.
      api.repairResume.mockImplementationOnce(() => respond(202, { operationId: REPAIR, outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' }));
      fireEvent.click(within(expired).getByRole('button', { name: m['admin.access.repair_retry']() }));
      await waitFor(() => expect(within(expired).getByTestId('repair-result')).toHaveTextContent(m['admin.access.repair_result_maintenance']()));
      expect(api.repairResume).toHaveBeenCalledWith({ param: { operationId: REPAIR }, json: {} });
      expect(within(expired).getByTestId('repair-result')).toHaveTextContent(REPAIR);

      // Once the notifications are accepted, the stored result: closed as unproven says the earlier outcome is unknown.
      api.repairResume.mockImplementationOnce(() =>
        respond(200, { operationId: REPAIR, outcome: 'repaired', resolution: 'closed-unproven', targetOperationId: 'x'.repeat(24) }),
      );
      fireEvent.click(within(expired).getByRole('button', { name: m['admin.access.repair_retry']() }));
      await waitFor(() => expect(within(expired).getByTestId('repair-result')).toHaveTextContent(m['admin.access.repair_result_closed_unproven']()));

      // A stopped repair that may have changed something says so.
      api.repairResume.mockImplementationOnce(() => respond(200, { operationId: REPAIR, outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: true }));
      fireEvent.click(within(expired).getByRole('button', { name: m['admin.access.repair_retry']() }));
      await waitFor(() => expect(within(expired).getByTestId('repair-result')).toHaveTextContent(m['admin.access.repair_result_failed_partial']()));

      // No repair form, no command sent from the page, and nothing read about a Page beyond the listing.
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryAllByLabelText(/target|pointer|manager/i)).toEqual([]);
      for (const call of api.repairResume.mock.calls) expect((call[0] as { json: unknown }).json).toEqual({});
      expect(api.repairGet).not.toHaveBeenCalled();
    });
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  rolesGet: vi.fn(),
  appInfoGet: vi.fn(),
  userSearch: vi.fn(),
  calls: [] as string[],
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    app: { info: { $get: api.appInfoGet } },
    admin: {
      roles: { $get: api.rolesGet },
      users: { $get: api.userSearch },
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

import * as m from '@paraglide/messages.js';
import { levelLabel, principalTypeLabel } from '@/lib/page-access-labels';
import AdminAccessPage from './page';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const EVERYONE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const EDITORS = 'dddddddddddddddddddddddd';
const role = (
  id: string,
  displayName: string,
  membership: 'explicit' | 'implicit-all' = 'explicit',
  ownership: Record<string, unknown> = { kind: 'unowned' },
) => ({
  ownership,
  id,
  displayName,
  normalizedName: displayName.toLowerCase(),
  description: '',
  color: null,
  order: 0,
  membership,
  protected: membership === 'implicit-all',
  status: 'active',
  memberCount: 0,
});
const UMA = 'a1'.repeat(12);
const BOB = 'b2'.repeat(12);
const listedUser = (id: string, name: string, username: string) => ({ _id: id, name, username, email: `${username}@example.com`, image: null, status: 2 });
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
const everyone = () => screen.getByRole('group', { name: m['edit.page_access.everyone_level_label']() });
const everyoneAt = (level: string) => within(everyone()).getByRole('radio', { name: levelLabel(level) });
const pickEveryone = (level: string) => fireEvent.click(everyoneAt(level));
/** Waits for the default to load, then the role and user rows below the everyone field (there may be none). */
const rootRows = async () => {
  await screen.findByRole('group', { name: m['edit.page_access.everyone_level_label']() });
  return screen.queryAllByTestId('root-policy-row');
};
const rows = () => screen.getAllByTestId('root-policy-row');
const levelTrigger = (index: number) => screen.getAllByRole('combobox', { name: m['edit.page_access.level']() })[index];

/** Opens a Radix Select by its trigger and picks the option with this visible text. */
const pick = (trigger: HTMLElement, option: string) => {
  act(() => trigger.click());
  const choice = screen.getAllByRole('option').find((candidate) => candidate.textContent === option);
  if (!choice)
    throw new Error(
      `no option "${option}" in ${screen
        .getAllByRole('option')
        .map((o) => o.textContent)
        .join(', ')}`,
    );
  act(() => choice.click());
};

beforeEach(() => {
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= vi.fn(() => false);
  Element.prototype.releasePointerCapture ??= vi.fn();
  for (const fn of [
    api.rootGet,
    api.rootPut,
    api.auditGet,
    api.recoveryGet,
    api.sweepPost,
    api.repairGet,
    api.repairResume,
    api.rolesGet,
    api.appInfoGet,
    api.userSearch,
  ])
    fn.mockReset();
  api.userSearch.mockImplementation(() => respond(200, { users: [listedUser(UMA, 'Uma', 'uma'), listedUser(BOB, 'Bob', 'bob')], pager: { next: null } }));
  api.rolesGet.mockImplementation(() => respond(200, { items: [role(EVERYONE, 'everyone', 'implicit-all'), role(EDITORS, 'Editors')], next: null }));
  api.appInfoGet.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ authorityMode: 'model' }) }));
  api.calls.length = 0;
  revision = '1'.repeat(24);
  api.rootGet.mockImplementation(() => {
    api.calls.push('GET');
    return respond(200, {
      health: 'healthy',
      policyId: 'p'.repeat(24),
      headRevision: revision,
      authorizationEpoch: 3,
      everyoneRoleId: EVERYONE,
      roleNames: {},
      userNames: {},
      bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'manage' }],
    });
  });
  api.auditGet.mockImplementation(() => respond(200, { items: [], next: null, userNames: {} }));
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
    await rootRows();
    // The revision is kept for the stale-edit check only; nothing on the page shows it.
    expect(document.body).not.toHaveTextContent(revision);

    // Lower everyone: the first answer is a replayed refusal with no digest. The page reads the root again, asks again unconfirmed
    // under a new key, shows the reason it gets, and publishes the confirmation under yet another key.
    pickEveryone('read');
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
    await rootRows();
    const startedAt = revision;
    pickEveryone('edit');

    // Another administrator publishes meanwhile; the page reads the new head, and the edit in progress stays.
    revision = '2'.repeat(24);
    const reads = api.rootGet.mock.calls.length;
    await act(() => client.refetchQueries());
    expect(api.rootGet.mock.calls.length).toBeGreaterThan(reads);
    expect(everyoneAt('edit')).toBeChecked();

    api.rootPut.mockImplementationOnce(() => respond(409, { error: { code: 'POLICY_REVISION_STALE', message: 'stale' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
    expect(putBody(0)).toEqual({ expectedRevision: startedAt, bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'edit' }] });

    // Discarding is a small text link right under Save; it shows the current root, and a save from there is
    // published over the revision it shows.
    const discard = screen.getByRole('button', { name: m['admin.access.discard_draft']() });
    expect(discard).not.toHaveAttribute('data-slot', 'button');
    expect(screen.getByRole('button', { name: m['admin.access.save_root']() }).nextElementSibling).toBe(discard);
    fireEvent.click(discard);
    expect(everyoneAt('manage')).toBeChecked();
    api.rootPut.mockImplementationOnce(() =>
      respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '3'.repeat(24) }),
    );
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(2));
    expect(putBody(1)).toMatchObject({ expectedRevision: revision });
  });

  it('E-1 の状態確認で DESTRUCTIVE_CONFIRMATION_REQUIRED の code-only replay を受けると、root GET → 新 key 未確認 PUT で確認内容を取り直してダイアログを出し、さらに新 key で確認を送る', async () => {
    renderPage();
    await rootRows();
    pickEveryone('read');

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

  it('editing a row after the confirmation was asked withdraws it, so the old bindings are never published', async () => {
    renderPage();
    await rootRows();
    pickEveryone('read');
    api.rootPut.mockImplementationOnce(() =>
      respond(409, {
        error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm', details: { digest: 'd'.repeat(64), reason: 'root-everyone-lowered' } },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await screen.findByRole('alertdialog', { name: m['admin.access.confirm_heading']() });

    pickEveryone('comment');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(api.rootPut).toHaveBeenCalledTimes(1);
  });

  it('a confirmation a status check asks for a held publish is not offered once the form was edited since', async () => {
    renderPage();
    await rootRows();
    pickEveryone('read');
    api.rootPut.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));

    pickEveryone('comment');
    api.rootPut.mockImplementationOnce(() =>
      respond(409, {
        error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm', details: { digest: 'd'.repeat(64), reason: 'root-everyone-lowered' } },
      }),
    );
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(status()).not.toHaveTextContent(m['admin.authorization.status_unknown']()));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('a held publish that later succeeds on a status check keeps an edit made after it was sent', async () => {
    renderPage();
    await rootRows();
    pickEveryone('edit');
    api.rootPut.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));

    pickEveryone('comment');
    api.rootPut.mockImplementationOnce(() =>
      respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
    );
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(putBody(1)).toMatchObject({ bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'edit' }] });
    expect(everyoneAt('comment')).toBeChecked();
    expect(screen.getByRole('button', { name: m['admin.access.discard_draft']() })).toBeInTheDocument();
  });

  it('a held publish that succeeds on a status check with no edit since clears the draft', async () => {
    renderPage();
    await rootRows();
    pickEveryone('edit');
    api.rootPut.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));

    api.rootPut.mockImplementationOnce(() =>
      respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
    );
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(screen.queryByRole('button', { name: m['admin.access.discard_draft']() })).not.toBeInTheDocument();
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

  describe('既定の権限・変更履歴・対応が必要な権限データを平易な表示で出す', () => {
    const typeTrigger = (index: number) => screen.getAllByRole('combobox', { name: m['edit.page_access.principal_type']() })[index];
    const whoTrigger = (index: number) => screen.getAllByRole('combobox', { name: m['edit.page_access.principal_id']() })[index];
    const allClear = () =>
      respond(200, {
        categories: Object.fromEntries(
          [
            'dangling-pointer',
            'head-without-rows',
            'manager-less',
            'stale-marker',
            'expired-operation',
            'marker-value-diverged',
            'recovery-required-operation',
            'pending-creation',
            'held-search-work',
            'pointer-gate',
            'malformed-marker-evidence',
          ].map((key) => [key, category()]),
        ),
        healthIssues: category(),
      });

    it('shows each default entry by localised kind, Role name and level, and picks a Role by name', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: { [UMA]: { name: 'Uma', username: 'uma' } },
          bindings: [
            { principalType: 'role', principalId: EVERYONE, level: 'read' },
            { principalType: 'role', principalId: 'f'.repeat(24), level: 'edit' },
            { principalType: 'user', principalId: UMA, level: 'none' },
            { principalType: 'linkClaimant', principalId: '*', level: 'comment' },
          ],
        }),
      );
      renderPage();
      await rootRows();
      // Everyone has its own field, so the rows' controls start at index 0.
      expect(everyoneAt('read')).toBeChecked();
      expect(typeTrigger(0)).toHaveTextContent(principalTypeLabel('role'));
      expect(typeTrigger(1)).toHaveTextContent(principalTypeLabel('user'));
      expect(typeTrigger(2)).toHaveTextContent(principalTypeLabel('linkClaimant'));
      expect(levelTrigger(0)).toHaveTextContent(levelLabel('edit'));
      expect(levelTrigger(1)).toHaveTextContent(levelLabel('none'));
      // A Role the list does not hold keeps its id rather than reading as another Role.
      await waitFor(() => expect(whoTrigger(0)).toHaveTextContent(m['edit.page_access.role_unknown']({ id: 'f'.repeat(24) })));
      // A user entry is shown by the name the default's read gave it.
      expect(await within(rows()[1]).findByText('Uma')).toBeInTheDocument();
      expect(rows()[1]).toHaveTextContent('@uma');
      expect(rows()[1]).not.toHaveTextContent(UMA);

      pick(whoTrigger(0), 'Editors');
      api.rootPut.mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
      expect((putBody(0).bindings as unknown[])[1]).toEqual({ principalType: 'role', principalId: EDITORS, level: 'edit' });
      expect((putBody(0).bindings as unknown[])[0]).toEqual({ principalType: 'role', principalId: EVERYONE, level: 'read' });
    });

    it('lists a Role another row already binds without letting it be chosen again', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: { [EDITORS]: 'Editors' },
          userNames: {},
          bindings: [
            { principalType: 'role', principalId: EVERYONE, level: 'read' },
            { principalType: 'role', principalId: EDITORS, level: 'edit' },
          ],
        }),
      );
      renderPage();
      await rootRows();
      await waitFor(() => expect(whoTrigger(0)).toHaveTextContent('Editors'));
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.add_binding']() }));
      act(() => whoTrigger(1).click());
      expect(screen.getByRole('option', { name: 'Editors' })).toHaveAttribute('aria-disabled', 'true');
      // everyone has its own row and is never offered here.
      expect(screen.queryByRole('option', { name: m['edit.page_access.principal_everyone']() })).toBeNull();
    });

    it('picks a user entry by searching the admin user list, and keeps an id it cannot name as an unknown user', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: { [UMA]: { name: 'Uma', username: 'uma' } },
          bindings: [
            { principalType: 'role', principalId: EVERYONE, level: 'read' },
            { principalType: 'user', principalId: UMA, level: 'edit' },
            { principalType: 'user', principalId: 'c'.repeat(24), level: 'read' },
          ],
        }),
      );
      renderPage();
      await within((await rootRows())[0]).findByText('Uma');
      // An id the user list does not hold is still shown, by id, and the row can still be removed.
      expect(rows()[1]).toHaveTextContent(m['user_picker.unknown_user']({ id: 'c'.repeat(24) }));
      expect(within(rows()[1]).getByRole('button', { name: m['edit.page_access.remove_row']() })).toBeEnabled();

      // Choosing again searches the admin list; a user already listed is marked and cannot be picked twice.
      fireEvent.click(within(rows()[1]).getByRole('button', { name: m['user_picker.change']() }));
      fireEvent.change(within(rows()[1]).getByLabelText(m['user_picker.search_label']()), { target: { value: 'b' } });
      const results = await screen.findByRole('listbox', { name: m['user_picker.results']() });
      expect(api.userSearch.mock.calls[0][0]).toMatchObject({ query: { q: 'b' } });
      expect(within(results).getByRole('option', { name: /Uma/ })).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(within(results).getByRole('option', { name: /Bob/ }));
      expect(await within(rows()[1]).findByText('Bob')).toBeInTheDocument();

      api.rootPut.mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
      expect((putBody(0).bindings as unknown[])[2]).toEqual({ principalType: 'user', principalId: BOB, level: 'read' });
      expect((putBody(0).bindings as unknown[])[1]).toEqual({ principalType: 'user', principalId: UMA, level: 'edit' });
    });

    it('sets everyone apart as buttons from read to manage, not a removable row, and leaves the other rows as they were', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: {},
          bindings: [
            { principalType: 'user', principalId: UMA, level: 'edit' },
            { principalType: 'role', principalId: EVERYONE, level: 'comment' },
          ],
        }),
      );
      renderPage();
      const [other] = await rootRows();
      expect(within(everyone()).queryByRole('button', { name: m['edit.page_access.remove_row']() })).toBeNull();
      expect(within(everyone()).queryByRole('combobox')).toBeNull();
      expect(within(other).getByRole('button', { name: m['edit.page_access.remove_row']() })).toBeEnabled();
      expect(typeTrigger(0)).toHaveTextContent(principalTypeLabel('user'));

      expect(everyoneAt('comment')).toBeChecked();
      expect(
        within(everyone())
          .getAllByRole('radio')
          .map((radio) => radio.closest('label')?.textContent),
      ).toEqual(['read', 'comment', 'edit', 'manage'].map(levelLabel));
      pickEveryone('edit');

      api.rootPut.mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
      expect(putBody(0).bindings).toEqual([
        { principalType: 'role', principalId: EVERYONE, level: 'edit' },
        { principalType: 'user', principalId: UMA, level: 'edit' },
      ]);
    });

    it('removing every other row still sends everyone', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: {},
          bindings: [
            { principalType: 'role', principalId: EVERYONE, level: 'read' },
            { principalType: 'user', principalId: UMA, level: 'manage' },
          ],
        }),
      );
      renderPage();
      const [other] = await rootRows();
      fireEvent.click(within(other).getByRole('button', { name: m['edit.page_access.remove_row']() }));
      expect(screen.queryAllByTestId('root-policy-row')).toHaveLength(0);
      api.rootPut.mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
      expect(putBody(0).bindings).toEqual([{ principalType: 'role', principalId: EVERYONE, level: 'read' }]);
    });

    it('shows a stored default without everyone with everyone prefilled at read, so saving puts it back', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'healthy',
          policyId: 'p'.repeat(24),
          headRevision: revision,
          authorizationEpoch: 3,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: {},
          bindings: [{ principalType: 'user', principalId: UMA, level: 'manage' }],
        }),
      );
      renderPage();
      await rootRows();
      expect(everyoneAt('read')).toBeChecked();
      api.rootPut.mockImplementationOnce(() =>
        respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', policyId: 'p'.repeat(24), policyRevision: '2'.repeat(24) }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      await waitFor(() => expect(api.rootPut).toHaveBeenCalledTimes(1));
      expect(putBody(0).bindings).toEqual([
        { principalType: 'role', principalId: EVERYONE, level: 'read' },
        { principalType: 'user', principalId: UMA, level: 'manage' },
      ]);
    });

    it('explains a refusal for a default without everyone in words', async () => {
      renderPage();
      await rootRows();
      api.rootPut.mockImplementationOnce(() =>
        respond(400, { error: { code: 'VALIDATION_ERROR', message: 'x', details: { bindingErrors: [{ index: 0, code: 'everyone-required' }] } } }),
      );
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.save_root']() }));
      expect(await screen.findByText(m['admin.access.everyone_required']())).toBeInTheDocument();
    });

    it('keeps every control of a row and the form buttons at the same height', async () => {
      renderPage();
      await rootRows();
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.add_binding']() }));
      const row = rows()[0];
      for (const control of within(row).getAllByRole('combobox')) expect(control).toHaveAttribute('data-size', 'default');
      expect(within(row).getByRole('button', { name: m['edit.page_access.remove_row']() })).toHaveClass('size-9');
      for (const name of [m['admin.access.add_binding'](), m['admin.access.save_root']()])
        expect(screen.getByRole('button', { name })).toHaveAttribute('data-size', 'default');
    });

    it('warns in plain words when the default cannot be read, and says when it is not in effect yet', async () => {
      api.rootGet.mockImplementation(() =>
        respond(200, {
          health: 'unhealthy',
          code: 'null-head',
          policyId: 'p'.repeat(24),
          headRevision: null,
          authorizationEpoch: 3,
          bindings: null,
          everyoneRoleId: EVERYONE,
          roleNames: {},
          userNames: {},
        }),
      );
      api.appInfoGet.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ authorityMode: 'legacy' }) }));
      renderPage();
      expect(await screen.findByTestId('root-policy-unreadable')).toHaveTextContent(m['admin.access.root_unreadable']());
      expect(await screen.findByText(m['admin.access.root_legacy_note']())).toBeInTheDocument();
      expect(screen.getByTestId('root-policy-unreadable')).not.toHaveTextContent('null-head');
    });

    it('names a data import as the system, with no user to look up', async () => {
      api.auditGet.mockImplementation(() =>
        respond(200, {
          items: [
            {
              id: '2'.repeat(24),
              at: '2026-10-01T00:00:00.000Z',
              actorId: null,
              kind: 'user.import',
              target: { userId: 'b'.repeat(24) },
              operationId: 'p'.repeat(24),
              outcome: 'succeeded',
              detail: 'system-import',
            },
          ],
          next: null,
          userNames: {},
        }),
      );
      renderPage();
      const [event] = await screen.findAllByTestId('audit-event');
      expect(event).toHaveTextContent(m['admin.access.audit_kind_user_import']());
      expect(event).toHaveTextContent(m['admin.access.audit_actor']({ name: m['admin.access.audit_actor_import']() }));
    });

    it('names each history entry by what was done and the Role it concerns, and says when there is none', async () => {
      api.auditGet.mockImplementation(() =>
        respond(200, {
          items: [
            {
              id: '1'.repeat(24),
              at: '2026-10-01T00:00:00.000Z',
              actorId: 'a'.repeat(24),
              kind: 'membership.add',
              target: { roleId: EDITORS, userId: 'b'.repeat(24) },
              operationId: 'o'.repeat(24),
              outcome: 'refused',
              detail: null,
            },
          ],
          next: null,
          userNames: { ['a'.repeat(24)]: { name: '管理 太郎', username: 'taro' } },
        }),
      );
      renderPage();
      const [event] = await screen.findAllByTestId('audit-event');
      await waitFor(() => expect(event).toHaveTextContent(m['admin.access.audit_target_role']({ name: 'Editors' })));
      expect(event).toHaveTextContent(m['admin.access.audit_kind_membership_add']());
      expect(event).toHaveTextContent(m['admin.access.audit_outcome_refused']());
      expect(event).not.toHaveTextContent('membership.add');
      // The actor and the target user by name, each with the id kept on hover; a user the server could not name is unknown.
      const actor = within(event).getByText(m['admin.access.audit_actor']({ name: '管理 太郎 (@taro)' }));
      expect(actor).toHaveAttribute('title', 'a'.repeat(24));
      const target = within(event).getByText(m['admin.access.audit_target_user']({ name: m['user_picker.unknown_user']({ id: 'b'.repeat(24) }) }));
      expect(target).toHaveAttribute('title', 'b'.repeat(24));
      cleanup();

      api.auditGet.mockImplementation(() => respond(200, { items: [], next: null, userNames: {} }));
      renderPage();
      expect(await screen.findByText(m['admin.access.audit_empty']())).toBeInTheDocument();
      expect(screen.queryByRole('list', { name: m['admin.access.audit_heading']() })).not.toBeInTheDocument();
    });

    it('the audit list shows the new kind labels and the password-reset detail', async () => {
      const row = (index: number, kind: string, detail: string | null = null) => ({
        id: String(index).repeat(24),
        at: '2026-10-01T00:00:00.000Z',
        actorId: 'a'.repeat(24),
        kind,
        target: kind === 'page-creation.cancel' ? { pageId: 'c'.repeat(24) } : { userId: 'b'.repeat(24) },
        operationId: String(index).repeat(24),
        outcome: 'succeeded',
        detail,
      });
      api.auditGet.mockImplementation(() =>
        respond(200, {
          items: [
            row(1, 'user.password-reset'),
            row(2, 'user.identity-unlink', 'password-reset'),
            row(3, 'user.email-change'),
            row(4, 'page-creation.cancel', 'another-detail'),
          ],
          next: null,
          userNames: {},
        }),
      );
      renderPage();

      const [reset, unlink, email, cancel] = await screen.findAllByTestId('audit-event');
      expect(reset).toHaveTextContent(m['admin.access.audit_kind_user_password_reset']());
      expect(unlink).toHaveTextContent(m['admin.access.audit_kind_user_identity_unlink']());
      expect(unlink).toHaveTextContent(m['admin.access.audit_detail_password_reset']());
      expect(email).toHaveTextContent(m['admin.access.audit_kind_user_email_change']());
      expect(cancel).toHaveTextContent(m['admin.access.audit_kind_page_creation_cancel']());
      expect(reset).not.toHaveTextContent(m['admin.access.audit_detail_password_reset']());
      expect(cancel).not.toHaveTextContent('another-detail');
    });

    it('shows the import instruction for what an import left behind, never the metadata restore, and names its audit kind', async () => {
      const rows = (items: Record<string, unknown>[]) => category(items, []);
      api.recoveryGet.mockImplementation(() =>
        respond(200, {
          categories: Object.fromEntries([
            ...['dangling-pointer', 'head-without-rows', 'manager-less', 'stale-marker', 'marker-value-diverged', 'held-search-work', 'pointer-gate'].map(
              (key) => [key, category()],
            ),
            ['pending-creation', rows([{ pageId: '1'.repeat(24), code: 'creation-import-unpublished' }])],
            ['expired-operation', rows([{ operationId: '2'.repeat(24), kind: 'policy-edit', code: 'import-lease-expired' }])],
            ['recovery-required-operation', rows([{ operationId: '3'.repeat(24), kind: 'role-write', code: 'corrupt-evidence' }])],
            ['malformed-marker-evidence', category()],
          ]),
          healthIssues: category(),
        }),
      );
      api.auditGet.mockImplementation(() =>
        respond(200, {
          items: [
            {
              id: '4'.repeat(24),
              at: '2026-10-01T00:00:00.000Z',
              actorId: null,
              kind: 'page.import',
              target: { pageId: 'c'.repeat(24) },
              operationId: '4'.repeat(24),
              outcome: 'succeeded',
              detail: 'system-import',
            },
          ],
          next: null,
          userNames: {},
        }),
      );
      renderPage();

      for (const name of [m['admin.access.category_pending_creation'](), m['admin.access.category_expired_operation']()]) {
        const region = await screen.findByRole('region', { name });
        expect(region).toHaveTextContent(m['admin.access.repair_import_resume']());
        expect(region).not.toHaveTextContent(m['admin.access.repair_restore_metadata']());
      }
      // A row with no action that no import left keeps the restore instruction.
      expect(screen.getByRole('region', { name: m['admin.access.category_recovery_required']() })).toHaveTextContent(
        m['admin.access.repair_restore_metadata'](),
      );
      expect(await screen.findByTestId('audit-event')).toHaveTextContent(m['admin.access.audit_kind_page_import']());
    });

    it('the root default offers an owned Role with its provider and a conflicted one as such', async () => {
      api.rolesGet.mockImplementation(() =>
        respond(200, {
          items: [
            role(EVERYONE, 'everyone', 'implicit-all'),
            role(EDITORS, 'Editors', 'explicit', { kind: 'owned', provider: 'discord' }),
            role('c'.repeat(24), 'Writers', 'explicit', { kind: 'conflicted', providers: ['discord', 'other'] }),
          ],
          next: null,
        }),
      );
      renderPage();
      await rootRows();
      fireEvent.click(screen.getByRole('button', { name: m['admin.access.add_binding']() }));
      await waitFor(() => expect(whoTrigger(0)).toBeEnabled());
      act(() => whoTrigger(0).click());

      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        m['admin.access.role_owned_suffix']({ name: 'Editors', provider: 'discord' }),
        m['admin.access.role_conflicted_suffix']({ name: 'Writers' }),
      ]);
    });

    it('the audit list marks a change made by a role sync and a label change, and leaves other details alone', async () => {
      const row = (index: number, kind: string, detail: string) => ({
        id: String(index).repeat(24),
        at: '2026-10-01T00:00:00.000Z',
        actorId: 'a'.repeat(24),
        kind,
        target: { roleId: EDITORS },
        operationId: String(index).repeat(24),
        outcome: 'succeeded',
        detail,
      });
      api.auditGet.mockImplementation(() =>
        respond(200, {
          items: [
            row(1, 'membership.add', 'external-sync-discord'),
            row(2, 'external-key.set', 'label'),
            row(3, 'user.identity-unlink', 'password-reset'),
            row(4, 'membership.remove', 'external-sync-Not A Provider'),
          ],
          next: null,
          userNames: {},
        }),
      );
      renderPage();

      const [synced, relabelled, reset, other] = await screen.findAllByTestId('audit-event');
      const syncText = m['admin.access.audit_detail_external_sync']({ provider: 'discord' });
      expect(synced).toHaveTextContent(syncText);
      expect(relabelled).toHaveTextContent(m['admin.access.audit_detail_label']());
      expect(reset).toHaveTextContent(m['admin.access.audit_detail_password_reset']());
      for (const unmarked of [relabelled, reset, other]) expect(unmarked).not.toHaveTextContent(syncText);
      for (const unmarked of [synced, reset, other]) expect(unmarked).not.toHaveTextContent(m['admin.access.audit_detail_label']());
      expect(other).not.toHaveTextContent('external-sync');
    });

    it('reports one all-clear line when no category has rows, and lists only the flagged ones otherwise', async () => {
      // The default listing flags manager-less and the unreadable ones: those two get sections, the rest one line.
      renderPage();
      await screen.findByRole('region', { name: m['admin.access.category_manager_less']() });
      expect(screen.getAllByRole('region')).toHaveLength(2);
      expect(screen.getByText(m['admin.access.recovery_note']())).toBeInTheDocument();
      const clear = screen.getByTestId('recovery-clear');
      expect(clear).toHaveTextContent(m['admin.access.category_dangling_pointer']());
      expect(clear).not.toHaveTextContent(m['admin.access.category_manager_less']());
      expect(screen.queryByTestId('recovery-all-clear')).not.toBeInTheDocument();
      cleanup();

      api.recoveryGet.mockImplementation(allClear);
      renderPage();
      expect(await screen.findByTestId('recovery-all-clear')).toHaveTextContent(m['admin.access.recovery_none']({ count: 12 }));
      expect(screen.queryByRole('region')).not.toBeInTheDocument();
      expect(screen.queryByText(m['admin.access.recovery_note']())).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: m['admin.access.run_sweep']() })).toBeInTheDocument();
    });
  });
});

describe('AdminAccessPage and user pages', () => {
  it('says that a user always manages their user page and below', async () => {
    renderPage();
    await rootRows();
    expect(screen.getByText(m['edit.page_access.root_user_page_note']())).toBeInTheDocument();
  });
});

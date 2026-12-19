import type { PageHistoryEventRow, PageUser } from '@crowi/api-contract';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import enMessages from '../../../messages/en.json';
import jaMessages from '../../../messages/ja.json';
import { PageEventRow } from './page-event-row';

afterEach(cleanup);

const eventRow = (overrides: Partial<PageHistoryEventRow> = {}): PageHistoryEventRow => ({
  id: 'event-1',
  type: 'page_event',
  kind: 'page_renamed',
  payload: { fromPath: '/before', toPath: '/after', redirectCreated: false, subtree: false },
  operationId: null,
  sequence: 1,
  occurredAt: '2026-08-20T00:00:00.000Z',
  actor: null,
  ...overrides,
});

function renderEvent(event: PageHistoryEventRow) {
  return render(
    <table>
      <tbody>
        <PageEventRow event={event} />
      </tbody>
    </table>,
  );
}

const actor = (name: string): PageUser => ({
  _id: `${name.toLowerCase()}-id`,
  id: `${name.toLowerCase()}-id`,
  username: name.toLowerCase(),
  name,
  email: `${name.toLowerCase()}@example.com`,
  image: null,
  createdAt: '2026-08-20T00:00:00.000Z',
});

describe('PageEventRow table structure', () => {
  it('keeps empty From and To cells and an empty revision cell', () => {
    renderEvent(eventRow());

    const cells = within(screen.getByRole('row')).getAllByRole('cell');
    expect(cells).toHaveLength(5);
    expect(cells[0]).toBeEmptyDOMElement();
    expect(cells[1]).toBeEmptyDOMElement();
    expect(cells[4]).toBeEmptyDOMElement();
    expect(cells.every((cell) => !cell.hasAttribute('colspan'))).toBe(true);
  });

  it('renders the actor name as its own visible text', () => {
    renderEvent(eventRow({ actor: actor('Alice') }));

    expect(screen.getByText('Alice')).toBeVisible();
    expect(screen.getByLabelText('Alice')).toBeVisible();
  });
});

describe('PageEventRow detail', () => {
  it('renders both paths for a rename', () => {
    renderEvent(eventRow());

    expect(screen.getByTestId('event-detail')).toHaveTextContent('/before → /after');
  });

  it('renders the redirect badge only when a rename created a redirect', () => {
    const { rerender } = renderEvent(eventRow({ payload: { fromPath: '/before', toPath: '/after', redirectCreated: true, subtree: false } }));

    expect(screen.getByText('リダイレクト')).toBeInTheDocument();

    rerender(
      <table>
        <tbody>
          <PageEventRow event={eventRow()} />
        </tbody>
      </table>,
    );
    expect(screen.queryByText('リダイレクト')).toBeNull();
  });

  it('renders rename detail without reading payload.subtree', () => {
    renderEvent(eventRow({ payload: { fromPath: '/before', toPath: '/after', redirectCreated: false }, subtree: false }));

    expect(screen.getByTestId('event-detail')).toHaveTextContent('/before → /after');
  });

  it('renders only the original path for a trashed page', () => {
    renderEvent(eventRow({ kind: 'page_trashed', payload: { fromPath: '/kept/path', toPath: '/trash/kept/path' } }));
    const detail = within(screen.getByTestId('event-detail'));

    expect(detail.getByText('移動元: /kept/path')).toBeInTheDocument();
    expect(detail.queryByText(/\/trash\/kept\/path/)).toBeNull();
  });

  it('renders only the restored destination for a restored page', () => {
    renderEvent(eventRow({ kind: 'page_restored', payload: { fromPath: '/deleted/a', toPath: '/a' } }));
    const detail = within(screen.getByTestId('event-detail'));

    expect(detail.getByText('復元先: /a')).toBeInTheDocument();
    expect(detail.queryByText(/\/deleted\/a/)).toBeNull();
  });

  it('renders public and link-only visibility labels', () => {
    renderEvent(eventRow({ kind: 'visibility_changed', payload: { fromGrant: 1, toGrant: 2 } }));

    const detail = within(screen.getByTestId('event-detail'));
    const publicChip = detail.getByText('全員');
    const restrictedChip = detail.getByText('リンクのみ');

    expect(publicChip).toHaveAttribute('data-page-grant', '1');
    expect(publicChip).toHaveClass('bg-muted', 'text-muted-foreground');
    expect(publicChip).toBeVisible();
    expect(restrictedChip).toHaveAttribute('data-page-grant', '2');
    expect(restrictedChip.style.borderColor).toBe('var(--page-grant-accent)');
    expect(restrictedChip.style.color).toBe('var(--page-grant-accent)');
  });

  it('renders specified-user and owner-only visibility labels', () => {
    renderEvent(eventRow({ kind: 'visibility_changed', payload: { fromGrant: 3, toGrant: 4 } }));

    const detail = within(screen.getByTestId('event-detail'));

    expect(detail.getByText('指定ユーザー')).toHaveAttribute('data-page-grant', '3');
    expect(detail.getByText('自分のみ')).toHaveAttribute('data-page-grant', '4');
  });

  it('does not render detail for draft publication', () => {
    renderEvent(eventRow({ kind: 'draft_published', payload: { fromStatus: 'draft', toStatus: 'published' } }));

    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it('degrades to the summary when a required payload field is missing', () => {
    renderEvent(eventRow({ payload: { fromPath: '/before' } }));

    expect(screen.getByText('不明なユーザー')).toBeInTheDocument();
    expect(screen.getByText('ページ名を変更しました')).toBeInTheDocument();
    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it.each(['page_renamed', 'visibility_changed', 'page_trashed', 'page_restored'] as const)('degrades %s to the summary when payload is null', (kind) => {
    renderEvent(eventRow({ kind, payload: null as unknown as PageHistoryEventRow['payload'] }));

    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it('degrades a trashed event to the summary when toPath is missing', () => {
    renderEvent(eventRow({ kind: 'page_trashed', payload: { fromPath: '/a' } }));

    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it('degrades a restored event to the summary when toPath is missing', () => {
    renderEvent(eventRow({ kind: 'page_restored', payload: { fromPath: '/deleted/a' } }));

    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it('degrades to the summary when either visibility grant is unknown', () => {
    renderEvent(eventRow({ kind: 'visibility_changed', payload: { fromGrant: 1, toGrant: 99 } }));

    expect(screen.getByText('不明なユーザー')).toBeInTheDocument();
    expect(screen.getByText('公開範囲を変更しました')).toBeInTheDocument();
    expect(screen.queryByTestId('event-detail')).toBeNull();
  });

  it('truncates a long path while preserving the full detail in title', () => {
    const fromPath = `/${'from-segment/'.repeat(20)}page`;
    const toPath = `/${'to-segment/'.repeat(20)}page`;
    renderEvent(eventRow({ payload: { fromPath, toPath, redirectCreated: false, subtree: false } }));

    const detailText = screen.getByTestId('event-detail-text');
    expect(detailText).toHaveClass('truncate');
    expect(detailText).toHaveAttribute('title', `${fromPath} → ${toPath}`);
  });

  it('defines the same message keys in both locale catalogs', () => {
    expect(Object.keys(jaMessages).sort()).toEqual(Object.keys(enMessages).sort());
  });
});

describe('PageEventRow access policy changes', () => {
  const everyone = 'e'.repeat(24);
  const board = 'b'.repeat(24);
  const yamada = 'a'.repeat(24);
  const gone = 'd'.repeat(24);
  const names = {
    everyoneRoleId: everyone,
    roleNames: { [board]: '経営会議' },
    userNames: { [yamada]: { name: '山田', username: 'yamada' } },
  };
  const policyEvent = (accessPolicyChange?: PageHistoryEventRow['accessPolicyChange']) =>
    eventRow({
      kind: 'access_policy_changed',
      payload: { action: 'install', operationId: 'f'.repeat(24) },
      ...(accessPolicyChange ? { accessPolicyChange } : {}),
    });

  function renderWithNames(event: PageHistoryEventRow) {
    return render(
      <table>
        <tbody>
          <PageEventRow event={event} principalNames={names} />
        </tbody>
      </table>,
    );
  }

  it('lists each principal whose level changed, by name, and omits the unchanged ones', () => {
    renderWithNames(
      policyEvent({
        before: {
          inheritedFrom: { kind: 'root', path: null },
          bindings: [
            { principalType: 'role', principalId: everyone, level: 'read' },
            { principalType: 'user', principalId: yamada, level: 'edit' },
          ],
        },
        after: {
          inheritedFrom: null,
          bindings: [
            { principalType: 'role', principalId: board, level: 'manage' },
            { principalType: 'user', principalId: yamada, level: 'edit' },
            { principalType: 'linkClaimant', principalId: '*', level: 'read' },
            { principalType: 'user', principalId: gone, level: 'none' },
          ],
        },
      }),
    );

    const lines = within(screen.getByTestId('access-policy-changes'))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    // A Role or the link holder is never stored at none, so an absent one reads as none, as in the access panel. A user can
    // be denied with an explicit none, so an absent user reads as not set.
    expect(lines).toEqual([
      '全員 (everyone): 閲覧 → なし',
      'ロール 経営会議: なし → 管理',
      'リンクを知っている人: なし → 閲覧',
      `ユーザー 不明なユーザー (${gone}): 設定なし → なし`,
    ]);
    expect(screen.getByTestId('event-detail')).toHaveTextContent('このページ専用の権限を設定');
  });

  it("shows removing a user's explicit none, and omits a user absent on both sides or unchanged", () => {
    renderWithNames(
      policyEvent({
        before: {
          inheritedFrom: null,
          bindings: [
            { principalType: 'user', principalId: gone, level: 'none' },
            { principalType: 'user', principalId: yamada, level: 'none' },
          ],
        },
        after: { inheritedFrom: null, bindings: [{ principalType: 'user', principalId: yamada, level: 'none' }] },
      }),
    );

    const lines = within(screen.getByTestId('access-policy-changes'))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(lines).toEqual([`ユーザー 不明なユーザー (${gone}): なし → 設定なし`]);
  });

  it('names a user by name and username, and a deleted user or Role as unknown with the id', () => {
    const unknownRole = 'c'.repeat(24);
    renderWithNames(
      policyEvent({
        before: { inheritedFrom: null, bindings: [{ principalType: 'user', principalId: yamada, level: 'read' }] },
        after: {
          inheritedFrom: null,
          bindings: [
            { principalType: 'user', principalId: yamada, level: 'manage' },
            { principalType: 'user', principalId: gone, level: 'comment' },
            { principalType: 'role', principalId: unknownRole, level: 'edit' },
          ],
        },
      }),
    );

    const lines = within(screen.getByTestId('access-policy-changes'))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    // An unknown user reads as in the access panel: under the user kind, by id.
    expect(lines).toEqual([
      'ユーザー 山田 (@yamada): 閲覧 → 管理',
      `ユーザー 不明なユーザー (${gone}): 設定なし → コメント`,
      `不明なロール (${unknownRole}): なし → 編集`,
    ]);
  });

  it('shows only what happened for an entry recorded without its bindings', () => {
    renderWithNames(policyEvent());

    expect(screen.getByTestId('event-detail')).toHaveTextContent('このページ専用の権限を設定');
    expect(screen.queryByTestId('access-policy-changes')).toBeNull();
  });
});

describe('PageEventRow follow entries', () => {
  const yamada = 'a'.repeat(24);
  const names = { everyoneRoleId: 'e'.repeat(24), roleNames: {}, userNames: { [yamada]: { name: '山田', username: 'yamada' } } };
  const followEvent = (overrides: Partial<PageHistoryEventRow> & { cause: string }) => {
    const { cause, ...rest } = overrides;
    return eventRow({ kind: 'access_policy_changed', payload: { action: 'follow', operationId: 'f'.repeat(24), cause }, ...rest });
  };
  const change = (after: PageHistoryEventRow['accessPolicyChange'] extends infer C ? (C extends { after: infer A } ? A : never) : never) => ({
    before: {
      inheritedFrom: { kind: 'root' as const, path: null },
      bindings: [{ principalType: 'user' as const, principalId: yamada, level: 'read' as const }],
    },
    after,
  });

  function renderFollow(event: PageHistoryEventRow) {
    return render(
      <table>
        <tbody>
          <PageEventRow event={event} principalNames={names} />
        </tbody>
      </table>,
    );
  }

  it('says which anchor caused it and what the page follows now, with each principal before and after', () => {
    renderFollow(
      followEvent({
        cause: 'install',
        accessPolicyTrigger: { kind: 'page', path: '/hr/salary/' },
        accessPolicyChange: change({
          inheritedFrom: { kind: 'page', path: '/hr/salary/' },
          bindings: [{ principalType: 'user', principalId: yamada, level: 'manage' }],
        }),
      }),
    );

    expect(screen.getByText('このページが従う権限が変わりました')).toBeInTheDocument();
    // Exactly, not whitespace-normalised: a path label's spacing must not leave a space at the start or doubled.
    expect(screen.getByTestId('event-detail-text').textContent).toBe(
      '/hr/salary/ に権限が設定されたため、このページは /hr/salary/ の権限に従うようになりました',
    );
    const lines = within(screen.getByTestId('access-policy-changes'))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(lines).toEqual(['ユーザー 山田 (@yamada): 閲覧 → 管理']);
  });

  it('names an anchor the reader cannot view as such, and the default policy by name', () => {
    renderFollow(
      followEvent({
        cause: 'remove',
        accessPolicyTrigger: { kind: 'page', path: null },
        accessPolicyChange: change({ inheritedFrom: { kind: 'root', path: null }, bindings: [] }),
      }),
    );

    expect(screen.getByTestId('event-detail')).toHaveTextContent(
      '閲覧できないページの権限が解除されたため、このページは Wiki 全体の既定の権限に従うようになりました',
    );
  });

  it('describes its own move, a repair, and an entry that recorded no bindings', () => {
    const { rerender } = renderFollow(
      followEvent({
        cause: 'move',
        accessPolicyTrigger: { kind: 'self' },
        accessPolicyChange: change({ inheritedFrom: { kind: 'page', path: null }, bindings: [] }),
      }),
    );
    expect(screen.getByTestId('event-detail')).toHaveTextContent('このページは移動によって閲覧できないページの権限に従うようになりました');

    rerender(
      <table>
        <tbody>
          <PageEventRow event={followEvent({ cause: 'recovery' })} principalNames={names} />
        </tbody>
      </table>,
    );
    expect(screen.getByTestId('event-detail')).toHaveTextContent('管理者が権限の不整合を修復したため、このページは別の権限に従うようになりました');
    expect(screen.queryByTestId('access-policy-changes')).not.toBeInTheDocument();
  });

  it('has an English string for every Japanese one it uses', () => {
    const follow = Object.keys(jaMessages).filter(
      (key) => key.startsWith('page_history.detail_access_follow_') || key === 'page_history.event_access_policy_followed',
    );
    expect(follow.length).toBeGreaterThan(0);
    for (const key of follow) expect(enMessages).toHaveProperty([key]);
  });
});

describe('PageEventRow — deleted and unknown actors', () => {
  it('shows a deleted actor as the shared label, distinct from an unknown one', () => {
    renderEvent(eventRow({ actor: { ...actor('Gone'), name: '', username: '', email: '', deleted: true } }));
    expect(screen.getByText(jaMessages['users.deleted_user'])).toBeVisible();
    expect(screen.queryByText('Gone')).toBeNull();
    cleanup();
    renderEvent(eventRow({ actor: null }));
    expect(screen.getByText(jaMessages['page_history.unknown_user'])).toBeVisible();
    expect(screen.queryByText(jaMessages['users.deleted_user'])).toBeNull();
  });

  it('links an ordinary actor to its profile', () => {
    renderEvent(eventRow({ actor: actor('Alice') }));
    expect(screen.getByRole('link', { name: 'Alice' }).getAttribute('href')).toBe('/user/alice');
  });
});

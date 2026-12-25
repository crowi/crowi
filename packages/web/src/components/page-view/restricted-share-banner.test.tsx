import type { PageAccessSummary, PageWithRevision } from '@crowi/api-contract';
import { PageGrantEnum, PageStatusEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPageInviteUrl } from '@/lib/build-page-share-url';
import { RestrictedShareBanner, shouldShowRestrictedShareBanner } from './restricted-share-banner';

const KEY = 'k'.repeat(22);
const { usePageLinkShareKey, readKey } = vi.hoisted(() => ({ usePageLinkShareKey: vi.fn(), readKey: vi.fn() }));
vi.mock('@/lib/use-page-link-share', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-page-link-share')>()),
  usePageLinkShareKey,
}));
vi.mock('@/lib/api-client', () => ({ apiClient: { pages: { ':pageId': { access: { 'link-share': { $get: readKey } } } } } }));
usePageLinkShareKey.mockReturnValue({ data: KEY });

afterEach(() => {
  cleanup();
});

type PredicatePage = Pick<PageWithRevision, 'grant' | 'status'>;

function page(overrides: Partial<PredicatePage> = {}): PredicatePage {
  return { grant: PageGrantEnum.RESTRICTED, status: undefined, ...overrides };
}

describe('shouldShowRestrictedShareBanner', () => {
  // GRANT_RESTRICTED x { status missing (undefined) → show, status null
  // (the production shape returned by the API for a page that never had a
  // status written) → show, published → show, wip → hide, deprecated →
  // hide }. draft / deleted are excluded upstream (PageView's `!isDraft` /
  // deleted early-return), not by this predicate, but are covered here too
  // via the isDraft / isStaleRevision flags this function does take.
  it.each([
    ['missing status (undefined)', undefined, true],
    ['null status', null, true],
    ['published', PageStatusEnum.PUBLISHED, true],
    ['wip', PageStatusEnum.WIP, false],
    ['deprecated', PageStatusEnum.DEPRECATED, false],
  ] as const)('GRANT_RESTRICTED with %s status → %s', (_label, status, expected) => {
    expect(shouldShowRestrictedShareBanner(page({ status }), { isStaleRevision: false, isDraft: false, authorityMode: 'legacy', summary: null })).toBe(
      expected,
    );
  });

  it.each([
    ['PUBLIC', PageGrantEnum.PUBLIC],
    ['SPECIFIED', PageGrantEnum.SPECIFIED],
    ['OWNER', PageGrantEnum.OWNER],
  ] as const)('grant %s never shows the banner regardless of status', (_label, grant) => {
    expect(
      shouldShowRestrictedShareBanner(page({ grant, status: PageStatusEnum.PUBLISHED }), {
        isStaleRevision: false,
        isDraft: false,
        authorityMode: 'legacy',
        summary: null,
      }),
    ).toBe(false);
  });

  it('hides for a stale (historical) revision view even when otherwise eligible', () => {
    expect(
      shouldShowRestrictedShareBanner(page({ status: PageStatusEnum.PUBLISHED }), {
        isStaleRevision: true,
        isDraft: false,
        authorityMode: 'legacy',
        summary: null,
      }),
    ).toBe(false);
  });

  it('hides for a draft view even when otherwise eligible', () => {
    expect(
      shouldShowRestrictedShareBanner(page({ status: PageStatusEnum.PUBLISHED }), {
        isStaleRevision: false,
        isDraft: true,
        authorityMode: 'legacy',
        summary: null,
      }),
    ).toBe(false);
  });
});

const modelSummary = (linkClaimantEnabled: boolean, canManage = true): PageAccessSummary => ({
  authorityMode: 'model',
  accountLevel: 'read',
  effectiveLevel: 'read',
  operations: { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
  canManage,
  policyState: 'inherited',
  inheritedFrom: { kind: 'root', path: null },
  linkClaimantEnabled,
  ownPolicyAllowed: true,
});
const LEGACY_SUMMARY: PageAccessSummary = {
  authorityMode: 'legacy',
  accountLevel: null,
  operations: null,
  effectiveLevel: null,
  canManage: false,
  policyState: null,
  inheritedFrom: null,
  linkClaimantEnabled: null,
};

describe('U-5: legacy は grant RESTRICTED で現行文言、model は linkClaimantEnabled true で model 文言・false で非表示・grant 値に依存しない、mode 未確定と summary 未取得/失敗/legacy 応答で非表示、stale/draft/status 条件は両 mode で維持', () => {
  const live = { isStaleRevision: false, isDraft: false };

  it('legacy: the RESTRICTED grant decides and the legacy copy is shown', () => {
    expect(shouldShowRestrictedShareBanner(page({ grant: PageGrantEnum.RESTRICTED }), { ...live, authorityMode: 'legacy', summary: null })).toBe(true);
    expect(shouldShowRestrictedShareBanner(page({ grant: PageGrantEnum.PUBLIC }), { ...live, authorityMode: 'legacy', summary: modelSummary(true) })).toBe(
      false,
    );
    render(<RestrictedShareBanner pageId="p-legacy" variant="legacy" />);
    expect(screen.getByText(m['page.share.restricted_banner_title']())).toBeTruthy();
    expect(screen.getByText(m['page.share.restricted_banner_body']())).toBeTruthy();
  });

  it.each([
    ['PUBLIC', PageGrantEnum.PUBLIC],
    ['RESTRICTED', PageGrantEnum.RESTRICTED],
    ['SPECIFIED', PageGrantEnum.SPECIFIED],
    ['OWNER', PageGrantEnum.OWNER],
  ] as const)('model: the summary decides whatever the legacy grant (%s)', (_label, grant) => {
    expect(shouldShowRestrictedShareBanner(page({ grant }), { ...live, authorityMode: 'model', summary: modelSummary(true) })).toBe(true);
    expect(shouldShowRestrictedShareBanner(page({ grant }), { ...live, authorityMode: 'model', summary: modelSummary(false) })).toBe(false);
  });

  it('model: the copy speaks of the policy, not of becoming an editor, and names no level', () => {
    render(<RestrictedShareBanner pageId="p-model" variant="model" />);
    expect(screen.getByText(m['page.share.policy_banner_title']())).toBeTruthy();
    const body = m['page.share.policy_banner_body']();
    expect(screen.getByText(body)).toBeTruthy();
    expect(screen.queryByText(m['page.share.restricted_banner_body']())).toBeNull();
    for (const level of ['read', 'comment', 'edit', 'manage']) expect(body.toLowerCase()).not.toContain(level);
  });

  it('hides while the mode is unknown, and when the summary is unread, failed or a legacy answer', () => {
    expect(shouldShowRestrictedShareBanner(page(), { ...live, authorityMode: null, summary: modelSummary(true) })).toBe(false);
    expect(shouldShowRestrictedShareBanner(page(), { ...live, authorityMode: 'model', summary: null })).toBe(false);
    expect(shouldShowRestrictedShareBanner(page(), { ...live, authorityMode: 'model', summary: LEGACY_SUMMARY })).toBe(false);
  });

  it.each(['legacy', 'model'] as const)('%s: keeps the stale, draft and status conditions', (mode) => {
    const summary = modelSummary(true);
    const eligible = page({ grant: PageGrantEnum.RESTRICTED, status: PageStatusEnum.PUBLISHED });
    expect(shouldShowRestrictedShareBanner(eligible, { ...live, authorityMode: mode, summary })).toBe(true);
    expect(shouldShowRestrictedShareBanner(eligible, { isStaleRevision: true, isDraft: false, authorityMode: mode, summary })).toBe(false);
    expect(shouldShowRestrictedShareBanner(eligible, { isStaleRevision: false, isDraft: true, authorityMode: mode, summary })).toBe(false);
    for (const status of [PageStatusEnum.WIP, PageStatusEnum.DEPRECATED]) {
      expect(shouldShowRestrictedShareBanner(page({ grant: PageGrantEnum.RESTRICTED, status }), { ...live, authorityMode: mode, summary })).toBe(false);
    }
  });
});

describe('RestrictedShareBanner', () => {
  const pageId = 'page-restricted-1';

  it('banner shows the keyed URL to managers only', () => {
    const live = { isStaleRevision: false, isDraft: false, authorityMode: 'model' as const };
    expect(shouldShowRestrictedShareBanner(page(), { ...live, summary: modelSummary(true, false) })).toBe(false);
    expect(shouldShowRestrictedShareBanner(page(), { ...live, summary: modelSummary(true) })).toBe(true);
    // A caller the key read refuses (or has not answered yet) sees no banner at all.
    usePageLinkShareKey.mockReturnValueOnce({ data: undefined });
    const refused = render(<RestrictedShareBanner pageId={pageId} />);
    expect(refused.container).toBeEmptyDOMElement();
    refused.unmount();

    render(<RestrictedShareBanner pageId={pageId} />);
    expect(screen.getByDisplayValue(`${window.location.origin}/${pageId}?access=${KEY}`)).toBeTruthy();
  });

  it('renders the invite title and body copy', () => {
    render(<RestrictedShareBanner pageId={pageId} />);
    expect(screen.getByText(m['page.share.restricted_banner_title']())).toBeTruthy();
    expect(screen.getByText(m['page.share.restricted_banner_body']())).toBeTruthy();
  });

  it('displays the share URL with the access key', () => {
    render(<RestrictedShareBanner pageId={pageId} />);
    const input = screen.getByDisplayValue(buildPageInviteUrl(pageId, KEY)) as HTMLInputElement;
    expect(input.readOnly).toBe(true);
  });

  it('copies the displayed URL to the clipboard when the copy button is pressed', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<RestrictedShareBanner pageId={pageId} />);
    fireEvent.click(screen.getByRole('button', { name: m['page.share.copy']() }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(buildPageInviteUrl(pageId, KEY)));
  });

  it('has no dismiss / close UI (the banner is permanent, per spec)', () => {
    render(<RestrictedShareBanner pageId={pageId} />);
    expect(screen.queryByRole('button', { name: /dismiss|close/i })).toBeNull();
    // Only the one copy button — no second (dismiss) control.
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});

describe('RestrictedShareBanner after a change of policy re-keyed the page', () => {
  it('offers no URL while the key is read again or after that read failed, and the new one once it is read', async () => {
    const actual = await vi.importActual<typeof import('@/lib/use-page-link-share')>('@/lib/use-page-link-share');
    const { invalidateAfterPageAccessChange } = await vi.importActual<typeof import('@/lib/use-page-access')>('@/lib/use-page-access');
    usePageLinkShareKey.mockImplementation(actual.usePageLinkShareKey);
    const wire = (status: number, body: unknown) => ({ status, json: async () => body });
    readKey.mockResolvedValueOnce(wire(200, { accessKey: 'o'.repeat(22) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      render(createElement(QueryClientProvider, { client }, createElement(RestrictedShareBanner, { pageId: 'p1', variant: 'model' })));
      await screen.findByDisplayValue(buildPageInviteUrl('p1', 'o'.repeat(22)));

      let release: (value: unknown) => void = () => undefined;
      readKey.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
      act(() => invalidateAfterPageAccessChange(client));
      await waitFor(() => expect(readKey).toHaveBeenCalledTimes(2));
      expect(screen.queryByDisplayValue(buildPageInviteUrl('p1', 'o'.repeat(22)))).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();

      await act(async () => release(wire(500, {})));
      await waitFor(() => expect(client.getQueryState(['page-link-share', 'key', 'p1'])?.status).toBe('error'));
      expect(screen.queryByRole('textbox')).toBeNull();

      readKey.mockResolvedValueOnce(wire(200, { accessKey: 'n'.repeat(22) }));
      await act(async () => void (await client.refetchQueries({ queryKey: ['page-link-share', 'key', 'p1'] })));
      await screen.findByDisplayValue(buildPageInviteUrl('p1', 'n'.repeat(22)));
    } finally {
      usePageLinkShareKey.mockReset().mockReturnValue({ data: KEY });
    }
  });
});

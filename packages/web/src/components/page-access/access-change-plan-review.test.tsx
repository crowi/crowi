import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getStatus, postReview, postApprove, postResume, postReject, postCreate, getProgress, useAuth } = vi.hoisted(() => ({
  getProgress: vi.fn(),
  getStatus: vi.fn(),
  postReview: vi.fn(),
  postApprove: vi.fn(),
  postResume: vi.fn(),
  postReject: vi.fn(),
  postCreate: vi.fn(),
  useAuth: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    pages: { 'access-operations': { ':operationId': { $get: getProgress } } },
    'access-change-plans': {
      $post: postCreate,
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
vi.mock('@/lib/use-auth', () => ({ useAuth }));

import { accessChangePlanKeys } from '@/lib/use-access-change-plans';
import { AccessChangePlanReview } from './access-change-plan-review';

const ID = 'a'.repeat(24);
const ROLE = 'c'.repeat(24);
const USER = 'd'.repeat(24);
const EVERYONE = 'e'.repeat(24);
const PAGE = 'f'.repeat(24);
const REVIEW_ID = 'b'.repeat(24);
const ME = '1'.repeat(24);
const CREATED = new Date(Date.now() - 60_000).toISOString();
const EXPIRES = new Date(Date.now() + 23 * 3_600_000 + 60_000).toISOString();
const wire = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const refusal = (status: number, code: string) => wire(status, { error: { code, message: code } });

const counts = Object.fromEntries(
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
  ].map((name) => [name, null]),
);
const impactOf = (over: Record<string, unknown> = {}) => ({
  complete: true,
  truncated: false,
  unstable: false,
  evaluatedAt: '2026-01-01T00:00:00.000Z',
  limits: { activeUsers: 500, policies: 256, pages: 5000, userPolicyPairs: 128000, userPagePairs: 500000 },
  counts,
  countsVisibility: 'admin-only',
  blockers: [],
  pages: [{ pageId: PAGE, path: '/readable/page' }],
  hiddenCount: 2,
  displayTruncated: true,
  alreadyManagerlessPolicyIds: [],
  ...over,
});
const riskOf = (over: Record<string, unknown> = {}) => ({
  expands: true,
  contracts: false,
  changesInheritance: false,
  proposerLosesManage: null,
  approverLosesManage: false,
  noActionableManager: null,
  ...over,
});
const names = {
  everyoneRoleId: EVERYONE,
  roleNames: { [ROLE]: 'Editors', [EVERYONE]: 'everyone' },
  userNames: { [USER]: { name: 'Alice', username: 'alice' } },
};
const pageDiff = (over: Record<string, unknown> = {}) => ({
  kind: 'page-policy',
  pageId: PAGE,
  path: '/target/page',
  policyState: { before: 'inherited', after: 'explicit' },
  bindings: {
    before: [],
    after: [
      { principalType: 'role', principalId: EVERYONE, level: 'read' },
      { principalType: 'role', principalId: ROLE, level: 'edit' },
      { principalType: 'user', principalId: USER, level: 'manage' },
      { principalType: 'role', principalId: 'g'.repeat(24), level: 'read' },
    ],
  },
  inheritedSource: { before: { policyId: ID, kind: 'root', path: null }, after: { policyId: ID, kind: 'page', path: null } },
  linkShare: { before: null, after: 'read', change: 'enabled', explanation: 'Anyone with the link can read' },
  ...over,
});
const detailsOf = (over: Record<string, unknown> = {}) => ({
  command: { kind: 'page-policy.replace', pageId: PAGE, bindings: [] },
  hasChanges: true,
  diff: pageDiff(),
  impact: impactOf(),
  risk: riskOf(),
  approvable: true,
  ...names,
  ...over,
});
const planOf = (over: Record<string, unknown> = {}) => ({
  planId: ID,
  state: 'proposed',
  staleReason: null,
  proposerId: '2'.repeat(24),
  createdAt: CREATED,
  expiresAt: EXPIRES,
  reviewUrl: null,
  creationKey: 'k'.repeat(16),
  replay: false,
  digest: 'digest-1',
  restoreOfOperationId: null,
  execution: null,
  capabilities: { canReview: true, canApprove: false, canResume: false, canReject: true },
  details: detailsOf(),
  ...over,
});
const executionOf = (over: Record<string, unknown>) => ({
  outcome: 'pending',
  pendingReason: null,
  failureCode: null,
  operationFailureCode: null,
  retryAt: null,
  ...over,
});
const reviewBody = (over: Record<string, unknown> = {}) => ({
  planId: ID,
  digest: 'digest-1',
  reviewId: REVIEW_ID,
  reviewDigest: 'rd',
  hasChanges: true,
  diff: pageDiff({ path: '/review/path' }),
  impact: impactOf(),
  risk: riskOf(),
  approvable: true,
  ...names,
  requiredAcknowledgements: ['scope-expands', 'inheritance-changes'],
  validUntil: '2026-01-01T01:00:00.000Z',
  ...over,
});
const approvable = (over: Record<string, unknown> = {}) =>
  planOf({ capabilities: { canReview: true, canApprove: true, canResume: false, canReject: true }, ...over });
/** A review that says what the status details say, so the screen reads the same before and after it arrives. */
const reviewOf = (details: ReturnType<typeof detailsOf>, over: Record<string, unknown> = {}) => {
  const { command: _command, ...evaluated } = details;
  return reviewBody({ ...evaluated, ...over });
};
const reviews = (over: Record<string, unknown> = {}) => postReview.mockResolvedValue(wire(200, reviewBody(over)));
const status = () => screen.getByTestId('access-plan-status');
const admin = (n: Record<string, number | null>) => ({ countsVisibility: 'admin', counts: { ...counts, ...n } });

const mount = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => createElement(QueryClientProvider, { client }, createElement(AccessChangePlanReview, { planId: ID }));
  const view = render(ui());
  return { ...view, remount: () => view.rerender(ui()), client };
};
const showing = (plan: unknown) => getStatus.mockResolvedValue(wire(200, plan));
const text = (value: string) => screen.findByText(value, { exact: false });

beforeEach(() => {
  for (const fn of [getStatus, postReview, postApprove, postResume, postReject, postCreate, getProgress]) fn.mockReset();
  useAuth.mockReturnValue({ user: { id: ME } });
  reviews({ diff: pageDiff(), requiredAcknowledgements: ['scope-expands', 'inheritance-changes'] });
});

const approveButton = () => screen.findByRole('button', { name: m['access_plan.approve_button']() });
const enabled = async () => {
  const button = (await approveButton()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
};
const tick = async () => fireEvent.click(await screen.findByRole('checkbox'));

describe('AccessChangePlanReview display', () => {
  it('titles the change in words, with no id, ISO string or count beside it, and the remaining time', async () => {
    showing(planOf());
    mount();
    expect(await screen.findByRole('heading', { level: 1, name: m['access_plan.title_page_replace']({ path: '/target/page' }) })).toBeTruthy();
    const header = screen.getByRole('heading', { level: 1 }).closest('header') as HTMLElement;
    expect(header.textContent).not.toContain(ID);
    expect(header.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(header.textContent).toContain('23');
    expect(document.body.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it.each([
    ['the reader', ME, {}, m['access_plan.by_you']()],
    ['someone else', USER, { [USER]: { name: 'Alice', username: 'alice' } }, m['access_plan.by_name']({ name: 'Alice' })],
    ['a deleted user', USER, { [USER]: { name: '', username: '', deleted: true } }, m['access_plan.by_deleted']()],
    ['a user without a name', USER, {}, m['access_plan.by_someone']()],
  ])('names a proposal by %s', async (_name, proposerId, userNames, expected) => {
    const details = detailsOf({ userNames });
    showing(planOf({ proposerId, details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    expect(await screen.findByText(expected)).toBeTruthy();
  });

  it('shows each principal once, with the level change in words, and the inheritance sentence', async () => {
    showing(planOf());
    mount();
    expect(await screen.findByText(m['access_plan.principal_role']({ name: 'Editors' }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.principal_user']({ name: 'Alice (@alice)' }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.principal_role']({ name: m['access_plan.unknown_role']() }))).toBeTruthy();
    expect(
      screen.getByText(m['access_plan.changed_from_to']({ before: m['access_plan.unspecified'](), after: m['edit.page_access.level_manage']() })),
    ).toBeTruthy();
    expect(screen.getByText(m['access_plan.leaving_inherit_root']())).toBeTruthy();
    expect(screen.queryByText('Anyone with the link can read', { exact: false })).toBeNull();
  });

  it('hides people counts from a reader who is not an admin and says so', async () => {
    const details = detailsOf({ impact: impactOf() });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    expect(await screen.findByText(m['access_plan.counts_admin_only']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.count_users_gaining_read']())).toBeNull();
  });

  it('leaves out zero counts, shows a hidden proposer loss as private, and keeps a Role change free of risk lines', async () => {
    const details = detailsOf({ impact: impactOf(admin({ usersGainingRead: 3, usersLosingRead: 0 })) });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    const first = mount();
    expect(await screen.findByText(m['access_plan.count_users_gaining_read']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.count_users_losing_read']())).toBeNull();
    expect(screen.getByText(m['access_plan.detail_proposer_loses']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.detail_private']())).toBeTruthy();
    first.unmount();

    const role = detailsOf({
      command: { kind: 'role.update', roleId: ROLE, values: { displayName: 'New' } },
      diff: {
        kind: 'role',
        roleId: ROLE,
        attributes: {
          before: { displayName: 'Editors', description: null, color: null, order: 0, status: 'active' },
          after: { displayName: 'New', description: null, color: null, order: 0, status: 'active' },
        },
      },
      risk: riskOf({ proposerLosesManage: null, approverLosesManage: null }),
    });
    showing(planOf({ details: role }));
    postReview.mockResolvedValue(wire(200, reviewOf(role)));
    mount();
    expect(await screen.findByText('Editors → New')).toBeTruthy();
    expect(screen.queryByText(m['access_plan.detail_proposer_loses']())).toBeNull();
    expect(screen.queryByText(m['access_plan.approver_keeps']())).toBeNull();
  });

  it.each([
    [2, true],
    [0, false],
    [null, false],
  ])('mentions the retained own settings only when there are some (%s)', async (n, shown) => {
    const details = detailsOf({ impact: impactOf(admin({ retainedChildAnchorCount: n })) });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    await screen.findByRole('checkbox');
    expect(screen.queryByText(m['access_plan.retained']({ n: n ?? 0 })) !== null).toBe(shown);
  });

  it('shows only the status when details is null', async () => {
    showing(planOf({ details: null, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false } }));
    mount();
    expect(await text(m['access_plan.minimal_status']())).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: m['access_plan.title_generic']() })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(postReview).not.toHaveBeenCalled();
  });

  it('shows the denied view without any body when the status is 404', async () => {
    getStatus.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    mount();
    expect(await text(m['access_plan.denied']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();
    expect(screen.getByRole('button', { name: m['access_plan.reload']() })).toBeTruthy();
  });
});

describe('AccessChangePlanReview link-claim warning', () => {
  const DIGEST = '1'.repeat(64);
  const warning = (over: Record<string, unknown> = {}) =>
    wire(409, {
      error: {
        code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
        message: 'x',
        details: { reason: 'link-claims-retired', digest: DIGEST, linkClaimantCount: 2, linkShareRevoked: false, ...over },
      },
    });
  const reviewAndApprove = async () => {
    // Without the everyone role, those who joined by the link have nothing else to read by.
    const diff = pageDiff({
      bindings: { before: [], after: [{ principalType: 'user', principalId: USER, level: 'manage' }] },
      linkShare: { before: 'read', after: null, change: 'disabled', explanation: null },
    });
    showing(approvable({ details: detailsOf({ diff }) }));
    reviews({ diff, requiredAcknowledgements: ['scope-expands', 'inheritance-changes'] });
    mount();
    await tick();
    fireEvent.click(await enabled());
  };

  it('asks after the acknowledgements, sends nothing more on cancel, and approves again with the digest on confirm', async () => {
    postApprove.mockResolvedValueOnce(warning());
    await reviewAndApprove();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['edit.page_access.confirm_link_claims_title']())).toBeTruthy();
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_claims_count']({ count: 2 }));
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_share_revoked']());
    expect(screen.queryByText(m['access_plan.refused_heading']({ op: m['access_plan.op_approve']() }))).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(postApprove).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));

    postApprove.mockResolvedValueOnce(warning());
    fireEvent.click(await enabled());
    const again = await screen.findByRole('alertdialog');
    const reviewsBeforeConfirm = postReview.mock.calls.length;
    postApprove.mockResolvedValueOnce(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(within(again).getByRole('button', { name: m['access_plan.approve_button']() }));
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(3));
    expect(postReview.mock.calls.length).toBe(reviewsBeforeConfirm);
    expect(postApprove.mock.calls[2][0].json).toEqual({
      digest: 'digest-1',
      reviewId: REVIEW_ID,
      acknowledgements: expect.arrayContaining(['scope-expands', 'inheritance-changes']),
      linkClaimConfirmationDigest: DIGEST,
    });
  });

  it('says only that shared links stop working when nobody joined, and that the number is unknown when it could not be counted', async () => {
    postApprove.mockResolvedValueOnce(warning({ linkClaimantCount: 0, linkShareRevoked: true }));
    await reviewAndApprove();
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_share_revoked']());
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_claims_count']({ count: 0 }));
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_claims_one']());
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    postApprove.mockResolvedValueOnce(warning({ linkClaimantCount: null, linkShareRevoked: null }));
    fireEvent.click(await enabled());
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_claims_unknown']());
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_share_maybe_revoked']());
  });

  it('says that those people can still open the page when everyone can', async () => {
    const details = detailsOf({
      diff: pageDiff({
        policyState: { before: 'explicit', after: 'explicit' },
        bindings: { before: [], after: [{ principalType: 'role', principalId: detailsOf().everyoneRoleId, level: 'read' }] },
        linkShare: { before: 'read', after: null, change: 'disabled', explanation: null },
      }),
    });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    await tick();
    postApprove.mockResolvedValueOnce(warning());
    fireEvent.click(await enabled());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(m['access_plan.link_record_removed']({ count: 2 }));
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_claims_count']({ count: 2 }));
  });

  it('says in the evaluation details that link holders are checked at approval, only when the server counts them', async () => {
    const linked = detailsOf({ diff: pageDiff({ linkShare: { before: 'read', after: 'read', change: 'unchanged', explanation: null } }) });
    showing(planOf({ details: linked }));
    postReview.mockResolvedValue(wire(200, reviewOf(linked)));
    const first = mount();
    expect(await text(m['access_plan.detail_link_claims_value']())).toBeTruthy();
    first.unmount();
    const details = detailsOf({ diff: pageDiff({ policyState: { before: 'explicit', after: 'explicit' } }) });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    await screen.findByRole('checkbox');
    expect(screen.queryByText(m['access_plan.detail_link_claims_value']())).toBeNull();
  });

  it('offers to check again after the dialog approval is refused as out of date', async () => {
    postApprove.mockResolvedValueOnce(warning());
    await reviewAndApprove();
    const dialog = await screen.findByRole('alertdialog');
    postApprove.mockResolvedValueOnce(refusal(409, 'REVIEW_STALE'));
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    fireEvent.click(await enabled());
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.recheck_button']() }));
    expect(await approveButton()).toBeTruthy();
  });
});

describe('AccessChangePlanReview review and approval', () => {
  const ackText = (phrases: string) => m['access_plan.ack_sentence']({ phrases });

  it('asks for one confirmation covering every acknowledgement and sends them all', async () => {
    showing(approvable());
    mount();
    const box = await screen.findByRole('checkbox');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(((await approveButton()) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(box);
    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(await enabled());
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(1));
    expect(postApprove.mock.calls[0][0].json).toEqual({
      digest: 'digest-1',
      reviewId: REVIEW_ID,
      acknowledgements: ['scope-expands', 'inheritance-changes'],
    });
    expect(postReview).toHaveBeenCalledTimes(2);
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('writes the confirmation from the required acknowledgements and shows none when there is nothing to confirm', async () => {
    const details = detailsOf({ impact: impactOf(admin({ usersGainingRead: 2, usersLosingRead: 1 })) });
    showing(approvable({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details, { requiredAcknowledgements: ['scope-expands', 'scope-contracts', 'approver-loses-manage'] })));
    const first = mount();
    const gain = m['access_plan.ack_gain']({ people: m['access_plan.people']({ n: 2 }) });
    const lose = m['access_plan.ack_lose']({ people: m['access_plan.people_one']() });
    const link = m['access_plan.ack_link']({ level: m['access_plan.link_level_read']() });
    const phrases = [gain, link, lose, m['access_plan.ack_approver_loses_manage']()].join('と、');
    expect(await screen.findByLabelText(ackText(phrases))).toBeTruthy();
    first.unmount();

    showing(approvable({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details, { requiredAcknowledgements: [] })));
    mount();
    expect(await enabled()).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('does not approve when the re-taken review counts differently, shows the new one and clears the tick', async () => {
    const counted = (n: number) => impactOf(admin({ usersGainingRead: n }));
    const details = detailsOf({ impact: counted(3) });
    showing(approvable({ details }));
    postReview.mockResolvedValueOnce(wire(200, reviewOf(details))).mockResolvedValue(wire(200, reviewOf(detailsOf({ impact: counted(4) }))));
    mount();
    await tick();
    fireEvent.click(await enabled());
    const notice = await text(m['access_plan.changed_notice']());
    await waitFor(() => expect(document.activeElement).toBe(notice.parentElement));
    expect(postApprove).not.toHaveBeenCalled();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(((await approveButton()) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('4')).toBeTruthy();
  });

  it('keeps approval available when the status says the review is over (canApprove false)', async () => {
    showing(planOf());
    mount();
    await tick();
    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(1));
    expect((await enabled()).disabled).toBe(false);
  });

  it('judges approval by the held review, not by the stored details', async () => {
    showing(approvable({ details: detailsOf({ approvable: false }) }));
    const first = mount();
    await tick();
    expect((await enabled()).disabled).toBe(false);
    first.unmount();

    showing(approvable());
    reviews({ diff: pageDiff(), approvable: false, impact: impactOf({ blockers: [{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: ID }] }) });
    mount();
    expect(await text(m['access_plan.blocker_transition']())).toBeTruthy();
    expect(((await approveButton()) as HTMLButtonElement).disabled).toBe(true);
  });

  it('removes names, levels and pages once a status read returns no details', async () => {
    showing(approvable());
    reviews({ diff: pageDiff({ path: '/review/path' }) });
    const view = mount();
    await screen.findByRole('checkbox');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('/review/path');
    expect(screen.getByText(m['access_plan.principal_role']({ name: 'Editors' }))).toBeTruthy();

    showing(planOf({ details: null, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false } }));
    await act(() => view.client.refetchQueries({ queryKey: accessChangePlanKeys.detail(ME, ID) }));
    expect(await text(m['access_plan.minimal_status']())).toBeTruthy();
    for (const gone of ['/review/path', 'Editors', 'Alice', '/readable/page', m['edit.page_access.level_manage']()])
      expect(screen.queryByText(gone, { exact: false })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
  });

  it('clears the tick while the content is hidden, even when the same review comes back', async () => {
    showing(approvable());
    const view = mount();
    await tick();
    const reread = () => act(() => view.client.refetchQueries({ queryKey: accessChangePlanKeys.detail(ME, ID) }));

    showing(planOf({ details: null, capabilities: caps() }));
    await reread();
    expect(await text(m['access_plan.minimal_status']())).toBeTruthy();

    showing(approvable());
    await reread();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.recheck_button']() }));
    expect(((await screen.findByRole('checkbox')) as HTMLInputElement).checked).toBe(false);
  });

  it('locks the confirmation while the approval re-takes the review', async () => {
    showing(approvable());
    mount();
    await tick();
    const approve = await enabled();
    postReview.mockReturnValue(new Promise(() => {}));
    fireEvent.click(approve);
    await waitFor(() => expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true));
  });

  it('says once each that the evaluation was cut short and that the state moved', async () => {
    const details = detailsOf({ impact: impactOf({ truncated: true, unstable: true }) });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    await screen.findByRole('checkbox');
    expect(screen.getAllByText(m['access_plan.detail_truncated']())).toHaveLength(1);
    expect(screen.getAllByText(m['access_plan.detail_unstable']())).toHaveLength(1);
  });

  it('shows why the automatic review was refused and checks again only on request', async () => {
    showing(planOf());
    postReview.mockResolvedValueOnce(refusal(429, 'RATE_LIMITED')).mockRejectedValueOnce(new Error('offline'));
    mount();
    expect(await text(m['access_plan.refused_rate_limited']())).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(postReview).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('RATE_LIMITED', { exact: false })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: m['access_plan.recheck_button']() }));
    expect(await text(m['access_plan.unknown_transport']({ op: m['access_plan.op_review']() }))).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.recheck_button']() }));
    expect(await approveButton()).toBeTruthy();
  });

  it('does not keep a review whose acknowledgement is unknown', async () => {
    showing(planOf());
    reviews({ requiredAcknowledgements: ['made-up'] });
    mount();
    expect(await text(m['access_plan.unknown_schema']({ op: m['access_plan.op_review']() }))).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
    expect(screen.getByRole('button', { name: m['access_plan.recheck_button']() })).toBeTruthy();
  });

  it('can check again and approve after the approval is refused as out of date', async () => {
    showing(approvable());
    mount();
    await tick();
    postApprove.mockResolvedValueOnce(refusal(409, 'REVIEW_STALE'));
    fireEvent.click(await enabled());
    expect(await text(m['access_plan.refused_review_stale']())).toBeTruthy();
    expect(screen.queryByText('REVIEW_STALE', { exact: false })).toBeNull();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.recheck_button']() }));
    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    const ready = await enabled();
    showing(approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) }));
    fireEvent.click(ready);
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.activeElement).toBe(status()));
  });

  it('lets a proposer who cannot review reject with the status digest', async () => {
    showing(planOf({ proposerId: ME, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: true } }));
    postReject.mockResolvedValue(wire(200, { planId: ID, state: 'rejected' }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.reject_button']() }));
    await waitFor(() => expect(postReject).toHaveBeenCalledTimes(1));
    expect(postReject.mock.calls[0][0].json).toEqual({ digest: 'digest-1' });
    expect(postReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: m['access_plan.recheck_button']() })).toBeNull();
  });
});

describe('AccessChangePlanReview guidance', () => {
  const finished = (state: string, over: Record<string, unknown> = {}) =>
    planOf({ state, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false }, ...over });
  const failed = (failureCode: string | null, operationFailureCode: string | null = null) =>
    finished('failed', { execution: executionOf({ outcome: 'failed', failureCode, operationFailureCode }) });

  it('explains a command-rejected failure and keeps its code in the details only', async () => {
    showing(failed('command-rejected', 'role-protected'));
    mount();
    expect(await text(m['access_plan.next_command_rejected']())).toBeTruthy();
    expect(status().textContent).not.toContain('role-protected');
    expect(screen.getByText('command-rejected / role-protected')).toBeTruthy();
  });

  it.each([
    ['region-unusable', 'failed_region_unusable', 'next_region_unusable'],
    ['region-busy', 'failed_region_busy', 'next_region_busy'],
  ] as const)('says what stood in the way of a change refused as %s', async (operationCode, reason, next) => {
    showing(failed('command-rejected', operationCode));
    mount();
    expect(await text(m[`access_plan.${reason}`]())).toBeTruthy();
    expect(await text(m[`access_plan.${next}`]())).toBeTruthy();
    expect(status().textContent).not.toContain(m['access_plan.next_command_rejected']());
  });

  it.each([
    ['approver-loses-manage', m['access_plan.next_approver_loses_manage']()],
    ['recovery-closed', m['access_plan.next_recovery_closed']()],
    [null, m['access_plan.failed_unknown']()],
  ])('explains a failure of %s', async (code, expected) => {
    showing(failed(code));
    mount();
    expect(await text(expected)).toBeTruthy();
  });

  it('guides stale plans by reason, and expired and rejected plans', async () => {
    showing(finished('stale', { staleReason: 'no-actionable-manager' }));
    const a = mount();
    expect(await text(m['access_plan.stale_no_actionable_manager']())).toBeTruthy();
    a.unmount();

    showing(finished('stale', { staleReason: 'evidence-changed' }));
    const b = mount();
    expect(await text(m['access_plan.stale_evidence_changed']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.next_repropose']())).toBeTruthy();
    b.unmount();

    showing(finished('stale', { staleReason: 'restore-source-conflict' }));
    const c = mount();
    expect(await text(m['access_plan.stale_restore_source_conflict']())).toBeTruthy();
    c.unmount();

    showing(finished('expired'));
    const d = mount();
    expect(await text(m['access_plan.state_expired']())).toBeTruthy();
    d.unmount();

    showing(finished('rejected'));
    mount();
    expect(await text(m['access_plan.state_rejected']())).toBeTruthy();
  });

  it('shows the completion sentence, and a superseded note', async () => {
    showing(finished('completed', { execution: executionOf({ outcome: 'applied-then-superseded' }) }));
    mount();
    expect(await text(m['access_plan.done_page_replace']({ path: '/target/page' }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.completed_superseded']())).toBeTruthy();
    expect(postReview).not.toHaveBeenCalled();
  });
});

describe('AccessChangePlanReview buttons', () => {
  it('offers retry from canResume and none for recovery-required', async () => {
    showing(
      planOf({
        state: 'executing',
        execution: executionOf({ pendingReason: 'evaluation-unavailable', retryAt: '2026-01-01T00:05:00.000Z' }),
        capabilities: { canReview: false, canApprove: false, canResume: true, canReject: false },
      }),
    );
    postResume.mockResolvedValue(wire(202, planOf({ state: 'executing', execution: executionOf({ pendingReason: 'in-progress' }) })));
    const first = mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.resume_button']() }));
    await waitFor(() => expect(postResume).toHaveBeenCalledTimes(1));
    first.unmount();

    showing(
      planOf({
        state: 'executing',
        execution: executionOf({ pendingReason: 'recovery-required' }),
        capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false },
      }),
    );
    mount();
    expect(await text(m['access_plan.executing_recovery_required']())).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.resume_button']() })).toBeNull();
  });

  it('offers a resend after an unknown approve, and not after a remount', async () => {
    showing(approvable());
    reviews({ requiredAcknowledgements: [] });
    const view = mount();
    postApprove.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(await enabled());
    const resend = await screen.findByRole('button', { name: m['access_plan.resend_button']() });
    expect(screen.getByText(m['access_plan.unknown_transport']({ op: m['access_plan.op_approve']() }))).toBeTruthy();

    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    const reviewsBeforeResend = postReview.mock.calls.length;
    fireEvent.click(resend);
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(2));
    expect(postApprove.mock.calls[1][0].json).toEqual(postApprove.mock.calls[0][0].json);
    expect(postReview.mock.calls.length).toBe(reviewsBeforeResend);
    view.unmount();

    showing(approvable());
    mount();
    await approveButton();
    expect(screen.queryByRole('button', { name: m['access_plan.resend_button']() })).toBeNull();
  });
});

describe('AccessChangePlanReview actor binding', () => {
  it('drops the held review when the actor changes and reads the new actor status', async () => {
    const details = detailsOf({ impact: impactOf(admin({ usersGainingRead: 43 })) });
    showing(approvable({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    const view = mount();
    await approveButton();

    useAuth.mockReturnValue({ user: { id: '9'.repeat(24) } });
    showing(planOf({ capabilities: { canReview: false, canApprove: false, canResume: false, canReject: true } }));
    view.remount();
    expect(await screen.findByText(m['access_plan.counts_admin_only']())).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('43')).toBeNull();
  });

  it('keeps the body on a refused write and hides approval when the refusal is a denial', async () => {
    showing(approvable());
    reviews({ requiredAcknowledgements: [] });
    postApprove.mockResolvedValue(refusal(403, 'PAGE_NOT_GRANTED'));
    mount();
    fireEvent.click(await enabled());
    expect(await text(m['access_plan.refused_forbidden']())).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('/target/page');
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
  });
});

const caps = (over: Record<string, boolean> = {}) => ({ canReview: false, canApprove: false, canResume: false, canReject: false, ...over });
const label = {
  review: () => m['access_plan.recheck_button'](),
  approve: () => m['access_plan.approve_button'](),
  reject: () => m['access_plan.reject_button'](),
  resume: () => m['access_plan.resume_button'](),
  resend: () => m['access_plan.resend_button'](),
  reload: () => m['access_plan.reload'](),
};
const button = (name: string) => screen.queryByRole('button', { name });
const refusedHeading = (op: 'review' | 'approve' | 'resume' | 'reject') => m['access_plan.refused_heading']({ op: m[`access_plan.op_${op}`]() });

describe('AccessChangePlanReview recovery branches', () => {
  beforeEach(() => reviews({ requiredAcknowledgements: [] }));

  it('drops the review on NO_ACTIONABLE_MANAGER and shows the re-read stale guidance without a recheck button', async () => {
    showing(approvable());
    postApprove.mockResolvedValue(refusal(422, 'NO_ACTIONABLE_MANAGER'));
    mount();
    const approve = await enabled();
    showing(planOf({ state: 'stale', staleReason: 'no-actionable-manager', capabilities: caps() }));
    fireEvent.click(approve);
    expect(await text(refusedHeading('approve'))).toBeTruthy();
    expect(await text(m['access_plan.stale_no_actionable_manager']())).toBeTruthy();
    expect(button(label.review())).toBeNull();
    expect(button(label.approve())).toBeNull();
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('drops the review on NO_CHANGES and offers to check again', async () => {
    showing(approvable());
    postApprove.mockResolvedValue(refusal(422, 'NO_CHANGES'));
    mount();
    const approve = await enabled();
    showing(planOf({ details: detailsOf({ hasChanges: false, approvable: false }) }));
    fireEvent.click(approve);
    expect(await text(refusedHeading('approve'))).toBeTruthy();
    expect(await screen.findByRole('button', { name: label.review() })).toBeTruthy();
    expect(status().textContent).toContain(m['access_plan.concl_no_changes']());
    expect(button(label.approve())).toBeNull();
  });

  it('keeps the held review for a re-approval after IMPACT_INCOMPLETE on approve', async () => {
    showing(approvable());
    postApprove.mockResolvedValueOnce(refusal(422, 'IMPACT_INCOMPLETE'));
    mount();
    fireEvent.click(await enabled());
    expect(await text(m['access_plan.refused_impact_incomplete']())).toBeTruthy();
    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(await enabled());
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(2));
  });

  it('shows the retry time of a busy review in local time', async () => {
    showing(planOf());
    postReview.mockResolvedValue(wire(503, { error: { code: 'IMPACT_BUSY', message: 'x', details: { retryAt: '2026-01-01T00:09:00.000Z' } } }));
    mount();
    expect(await text(m['access_plan.refused_impact_busy']())).toBeTruthy();
    expect(screen.queryByText('2026-01-01T00:09:00.000Z', { exact: false })).toBeNull();
  });

  it('shows a 409 PLAN_STALE refusal of reject and the re-read stale state', async () => {
    showing(planOf({ capabilities: caps({ canReject: true }) }));
    postReject.mockResolvedValue(refusal(409, 'PLAN_STALE'));
    mount();
    await screen.findByRole('button', { name: label.reject() });
    showing(planOf({ state: 'stale', staleReason: 'evidence-changed', capabilities: caps() }));
    fireEvent.click(screen.getByRole('button', { name: label.reject() }));
    expect(await text(m['access_plan.stale_evidence_changed']())).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(status()));
    // The card says the plan is unusable, so the refusal does not repeat it above the card.
    expect(screen.getAllByText(m['access_plan.state_stale']())).toHaveLength(1);
    expect(screen.queryByText(refusedHeading('reject'))).toBeNull();
    expect(button(label.reject())).toBeNull();
  });
});

describe('AccessChangePlanReview buttons by capabilities', () => {
  it('shows exactly the buttons the capabilities allow', async () => {
    postReview.mockResolvedValue(refusal(503, 'IMPACT_BUSY'));
    showing(planOf({ capabilities: caps({ canReview: true }) }));
    const a = mount();
    await screen.findByRole('button', { name: label.review() });
    expect(button(label.reject())).toBeNull();
    a.unmount();

    showing(planOf({ capabilities: caps({ canReject: true }) }));
    const b = mount();
    await screen.findByRole('button', { name: label.reject() });
    expect(button(label.review())).toBeNull();
    b.unmount();

    showing(planOf({ capabilities: caps({ canReview: true, canReject: true }) }));
    const c = mount();
    await screen.findByRole('button', { name: label.review() });
    expect(button(label.reject())).toBeTruthy();
    expect(button(label.approve())).toBeNull();
    c.unmount();

    showing(planOf({ capabilities: caps() }));
    mount();
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('offers retry in progress when canResume, and nothing otherwise', async () => {
    const executing = (c: Record<string, boolean>) =>
      planOf({ state: 'executing', execution: executionOf({ pendingReason: 'in-progress', retryAt: '2026-01-01T00:05:00.000Z' }), capabilities: caps(c) });
    showing(executing({ canResume: true }));
    const a = mount();
    expect(await screen.findByRole('button', { name: label.resume() })).toBeTruthy();
    expect(button(label.reload())).toBeTruthy();
    a.unmount();

    showing(executing({}));
    mount();
    await text(m['access_plan.state_executing']());
    expect(button(label.resume())).toBeNull();
  });

  it('keeps the buttons focusable plain buttons', async () => {
    postReview.mockResolvedValue(refusal(503, 'IMPACT_BUSY'));
    showing(planOf({ capabilities: caps({ canReview: true, canReject: true }) }));
    mount();
    for (const name of [label.review(), label.reject()]) {
      const target = await screen.findByRole('button', { name });
      expect((target as HTMLButtonElement).type).toBe('button');
      target.focus();
      expect(document.activeElement).toBe(target);
    }
  });

  it('offers a resend of the same resume body while executing, and drops it once the plan is terminal', async () => {
    showing(planOf({ state: 'executing', execution: executionOf({ pendingReason: 'evaluation-unavailable' }), capabilities: caps({ canResume: true }) }));
    postResume.mockRejectedValueOnce(new Error('offline'));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: label.resume() }));
    const resend = await screen.findByRole('button', { name: label.resend() });
    showing(planOf({ state: 'completed', execution: executionOf({ outcome: 'applied' }), capabilities: caps() }));
    postResume.mockResolvedValue(wire(200, planOf({ state: 'completed', execution: executionOf({ outcome: 'applied' }), capabilities: caps() })));
    fireEvent.click(resend);
    await waitFor(() => expect(postResume).toHaveBeenCalledTimes(2));
    expect(postResume.mock.calls[1][0].json).toEqual({});
    await waitFor(() => expect(button(label.resend())).toBeNull());
  });
});

describe('AccessChangePlanReview display sources', () => {
  const membership = (userId: string, userNames: Record<string, unknown>) =>
    detailsOf({
      command: { kind: 'membership.add', roleId: ROLE, userId },
      diff: { kind: 'membership', userId, roleId: ROLE, roleIds: { before: [], after: [ROLE] } },
      userNames,
    });

  it('names a membership change from userNames and roleNames, and says it reverts an earlier change', async () => {
    const details = membership(USER, { [USER]: { name: 'Alice', username: 'alice' } });
    showing(planOf({ restoreOfOperationId: '7'.repeat(24), details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    expect(await screen.findByRole('heading', { level: 1, name: m['access_plan.title_membership_add']({ user: 'Alice', role: 'Editors' }) })).toBeTruthy();
    expect(screen.getByText(m['access_plan.restores_earlier']())).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: m['access_plan.membership_heading']({ user: 'Alice (@alice)' }) })).toBeTruthy();
    expect(screen.getByText(m['access_plan.none']())).toBeTruthy();
  });

  it('names a deleted user by the shared label only', async () => {
    const GONE = '3'.repeat(24);
    const details = membership(GONE, { [GONE]: { name: '', username: '', deleted: true } });
    showing(planOf({ details }));
    postReview.mockResolvedValue(wire(200, reviewOf(details)));
    mount();
    expect(
      await screen.findByRole('heading', { level: 1, name: m['access_plan.title_membership_add']({ user: m['users.deleted_user'](), role: 'Editors' }) }),
    ).toBeTruthy();
    expect(screen.queryByText(/@/)).toBeNull();
  });
});

describe('AccessChangePlanReview readability and actor switching', () => {
  const executingPlan = () =>
    planOf({
      state: 'executing',
      execution: executionOf({ pendingReason: 'evaluation-unavailable', retryAt: '2026-01-01T00:05:00.000Z' }),
      capabilities: caps(),
    });

  it('hides details on a 403 read, stays hidden through a 503, comes back on a 200, and keeps them on a 5xx', async () => {
    showing(executingPlan());
    mount();
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toContain('/target/page');
    getStatus.mockResolvedValue(refusal(503, 'UNAVAILABLE'));
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    expect(await text(m['access_plan.transient_read_failed']())).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('/target/page');

    getStatus.mockResolvedValue(refusal(403, 'PAGE_NOT_GRANTED'));
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    expect(await text(m['access_plan.denied']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();

    getStatus.mockResolvedValue(refusal(503, 'UNAVAILABLE'));
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(4));
    expect(screen.getByText(m['access_plan.denied']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();

    showing(executingPlan());
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toContain('/target/page');
  });

  it('does not show details after a 403 when a fresh mount reads a 503', async () => {
    showing(executingPlan());
    const first = mount();
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toContain('/target/page');
    getStatus.mockResolvedValue(refusal(403, 'PAGE_NOT_GRANTED'));
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    expect(await text(m['access_plan.denied']())).toBeTruthy();
    first.unmount();

    getStatus.mockResolvedValue(refusal(503, 'UNAVAILABLE'));
    mount();
    expect(await text(m['access_plan.read_failed']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();
  });

  it('shows the denied view when a refused write is followed by a 404 read', async () => {
    showing(approvable());
    reviews({ requiredAcknowledgements: [] });
    postApprove.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    mount();
    const approve = await enabled();
    getStatus.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    fireEvent.click(approve);
    expect(await text(m['access_plan.denied']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();
    expect(button(label.approve())).toBeNull();
  });

  it('ignores an approve answer that arrives after switching to another actor', async () => {
    const B = '9'.repeat(24);
    showing(approvable());
    reviews({ diff: pageDiff(), requiredAcknowledgements: [] });
    let answer: (value: unknown) => void = () => {};
    postApprove.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = mount();
    fireEvent.click(await enabled());
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(1));
    expect(view.client.getQueryData(accessChangePlanKeys.detail(ME, ID))).toBeTruthy();

    useAuth.mockReturnValue({ user: { id: B } });
    showing(planOf({ capabilities: caps() }));
    view.remount();
    expect(await text(m['access_plan.counts_admin_only']())).toBeTruthy();
    const reads = getStatus.mock.calls.length;
    const bBefore = view.client.getQueryData(accessChangePlanKeys.detail(B, ID));

    answer(refusal(409, 'REVIEW_STALE'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(m['access_plan.refused_review_stale']())).toBeNull();
    expect(getStatus.mock.calls.length).toBe(reads);
    expect(view.client.getQueryData(accessChangePlanKeys.detail(B, ID))).toBe(bBefore);
  });
});

describe('AccessChangePlanReview focus and button places (AC-47)', () => {
  const caps = { canReview: true, canApprove: true, canResume: false, canReject: true };

  it('holds the approve place, disabled, while the check runs, ahead of Reject', async () => {
    postReview.mockReturnValue(new Promise(() => {}));
    showing(planOf({ capabilities: caps }));
    mount();
    const approve = (await approveButton()) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approve.nextElementSibling?.textContent).toBe(m['access_plan.reject_button']());
  });

  it('words a completed change as done and drops the note about checking at approval', async () => {
    const linked = detailsOf({ diff: pageDiff({ linkShare: { before: 'read', after: 'read', change: 'unchanged', explanation: null } }) });
    showing(planOf({ state: 'completed', details: linked, execution: executionOf({ outcome: 'applied' }) }));
    mount();
    expect(await screen.findByText(m['access_plan.done_leaving_inherit_root']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.leaving_inherit_root']())).toBeNull();
    expect(screen.queryByText(m['access_plan.detail_link_claims_value']())).toBeNull();
  });

  it('keeps the focus on the screen after a successful check', async () => {
    postReview.mockResolvedValueOnce(refusal(503, 'IMPACT_BUSY'));
    showing(planOf({ capabilities: caps }));
    mount();
    const recheck = await screen.findByRole('button', { name: m['access_plan.recheck_button']() });
    recheck.focus();
    fireEvent.click(recheck);
    await waitFor(() => expect(document.activeElement).toBe(status()));
  });
});

describe('the count of a running approval', () => {
  const OPERATION = '9'.repeat(24);
  const executing = (pendingReason: string) =>
    planOf({
      state: 'executing',
      execution: executionOf({ operationId: OPERATION, pendingReason }),
      capabilities: { canReview: false, canApprove: false, canResume: true, canReject: false },
    });
  const progressOf = (over: Record<string, unknown> = {}) =>
    wire(200, { operationId: OPERATION, state: 'running', stage: 'releasing', done: 100, total: 250, code: null, ...over });
  const resume = () => screen.queryByRole('button', { name: m['access_plan.resume_button']() });

  it('shows the pages done, hides the retry while it runs, and reads the plan again once it ends', async () => {
    showing(executing('in-progress'));
    getProgress.mockResolvedValue(progressOf());
    const { client } = mount();
    await text(m['edit.page_access.held_progress']({ done: 100, total: 250 }));
    expect(resume()).toBeNull();
    expect(getProgress).toHaveBeenCalledWith({ param: { operationId: OPERATION } });

    showing(planOf({ state: 'completed', execution: executionOf({ operationId: OPERATION, outcome: 'applied' }) }));
    getProgress.mockResolvedValue(progressOf({ state: 'applied', stage: null, done: 250 }));
    const reads = getStatus.mock.calls.length;
    await act(async () => {
      await client.refetchQueries({ queryKey: ['page-access', 'operation'] });
    });
    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByTestId('access-plan-progress')).toBeNull());
  });

  it('tells the approver the content follows, not that they may not see it, while the change hides the Page', async () => {
    showing({ ...executing('in-progress'), details: null });
    getProgress.mockResolvedValue(progressOf());
    mount();
    await text(m['access_plan.content_after_execution']());
    expect(screen.queryByText(m['access_plan.minimal_status']())).toBeNull();
  });

  it('still says anyone else may not see the content while it runs', async () => {
    showing({ ...executing('in-progress'), details: null });
    getProgress.mockResolvedValue(wire(404, { error: { code: 'NOT_FOUND' } }));
    mount();
    await text(m['access_plan.minimal_status']());
    expect(screen.queryByText(m['access_plan.content_after_execution']())).toBeNull();
  });

  it('keeps the retry for a plan waiting for its impact to be evaluated', async () => {
    showing(executing('evaluation-unavailable'));
    getProgress.mockResolvedValue(progressOf({ state: 'waiting', stage: 'preparing', done: null, total: null }));
    mount();
    await waitFor(() => expect(getProgress).toHaveBeenCalled());
    expect(resume()).not.toBeNull();
    expect(screen.queryByTestId('access-plan-progress')).toBeNull();
  });

  it('shows no count to someone the progress is not answered to', async () => {
    showing(executing('in-progress'));
    getProgress.mockResolvedValue(wire(404, { error: { code: 'NOT_FOUND' } }));
    mount();
    await waitFor(() => expect(getProgress).toHaveBeenCalled());
    await waitFor(() => expect(resume()).not.toBeNull());
    expect(screen.queryByTestId('access-plan-progress')).toBeNull();
  });
});

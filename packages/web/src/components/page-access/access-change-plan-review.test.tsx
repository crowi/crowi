import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getStatus, postReview, postApprove, postResume, postReject, postCreate, useAuth } = vi.hoisted(() => ({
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
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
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

const mount = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => createElement(QueryClientProvider, { client }, createElement(AccessChangePlanReview, { planId: ID }));
  const view = render(ui());
  return { ...view, remount: () => view.rerender(ui()), client };
};
const showing = (plan: unknown) => getStatus.mockResolvedValue(wire(200, plan));
const text = (value: string) => screen.findByText(value, { exact: false });

beforeEach(() => {
  for (const fn of [getStatus, postReview, postApprove, postResume, postReject, postCreate]) fn.mockReset();
  useAuth.mockReturnValue({ user: { id: ME } });
});

describe('AccessChangePlanReview display', () => {
  it('shows names, paths, risk, completeness and impact exactly as the plan carries them', async () => {
    showing(planOf());
    mount();
    expect(await text('/target/page')).toBeTruthy();
    expect(screen.getByText(new RegExp(m['access_plan.command_kind']({ kind: m['access_plan.kind_page_policy_replace']() })))).toBeTruthy();
    expect(screen.getByText(/Editors/)).toBeTruthy();
    expect(screen.getByText(/Alice \(@alice\)/)).toBeTruthy();
    expect(screen.getByText(m['access_plan.no_name']({ id: 'g'.repeat(24) }), { exact: false })).toBeTruthy();
    expect(screen.getByText(m['access_plan.inherited_source_before']({ source: m['access_plan.inherited_root']() }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.inherited_source_after']({ source: m['access_plan.private']() }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.risk_proposer_loses_manage']({ value: m['access_plan.private']() }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.risk_approver_loses_manage']({ value: m['access_plan.no']() }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.impact_complete']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.impact_evaluated_at']({ at: '2026-01-01T00:00:00.000Z' }))).toBeTruthy();
    expect(screen.getByText('/readable/page')).toBeTruthy();
    expect(screen.getByText(m['access_plan.pages_hidden']({ n: 2 }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.pages_display_truncated']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.counts_hidden']())).toBeTruthy();
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('shows only non-null counts to an admin and falls back to the page id and a private target', async () => {
    showing(
      planOf({
        details: detailsOf({
          impact: impactOf({
            countsVisibility: 'admin',
            counts: { ...counts, usersGainingRead: 3, pageUserPairsGainingRead: 7 },
            displayTruncated: false,
            hiddenCount: 0,
          }),
          diff: pageDiff({ path: null }),
        }),
      }),
    );
    mount();
    expect(await text(m['access_plan.count_users_gaining_read']({ n: 3 }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.count_page_user_pairs_gaining_read']({ n: 7 }))).toBeTruthy();
    expect(screen.queryByText(m['access_plan.counts_hidden']())).toBeNull();
    expect(screen.queryByText(m['access_plan.pages_hidden']({ n: 0 }))).toBeNull();
    expect(screen.getByText(m['access_plan.target_page_private']({ id: PAGE }))).toBeTruthy();
  });

  it('shows the link share explanation verbatim, hides it when unchanged, and notes inherit', async () => {
    showing(planOf());
    const first = mount();
    expect(await text('Anyone with the link can read')).toBeTruthy();
    first.unmount();
    showing(
      planOf({
        details: detailsOf({
          diff: pageDiff({
            policyState: { before: 'explicit', after: 'inherited' },
            linkShare: { before: null, after: null, change: 'unchanged', explanation: 'should not show' },
          }),
        }),
      }),
    );
    mount();
    expect(await text(m['access_plan.inherit_note']())).toBeTruthy();
    expect(screen.queryByText('should not show', { exact: false })).toBeNull();
  });

  it('shows only the status when details is null', async () => {
    showing(planOf({ details: null, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false } }));
    mount();
    expect(await text(m['access_plan.minimal_status']())).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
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
    postReview.mockResolvedValue(wire(200, reviewBody()));
    showing(approvable());
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    fireEvent.click(await screen.findByLabelText(m['access_plan.ack_scope_expands']()));
    fireEvent.click(screen.getByLabelText(m['access_plan.ack_inheritance_changes']()));
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.approve_button']() }));
  };

  it('asks after the acknowledgements, sends nothing more on cancel, and approves again with the digest on confirm', async () => {
    postApprove.mockResolvedValueOnce(warning());
    await reviewAndApprove();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['edit.page_access.confirm_link_claims_title']())).toBeTruthy();
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_claims_count']({ count: 2 }));
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_share_revoked']());
    expect(screen.queryByText(m['access_plan.refused_heading']({ op: m['access_plan.op_approve'](), code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED' }))).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(postApprove).toHaveBeenCalledTimes(1);

    postApprove.mockResolvedValueOnce(warning());
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.approve_button']() }));
    const again = await screen.findByRole('alertdialog');
    postApprove.mockResolvedValueOnce(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(within(again).getByRole('button', { name: m['access_plan.approve_button']() }));
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(3));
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
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.approve_button']() }));
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_claims_unknown']());
    expect(dialog.textContent).toContain(m['edit.page_access.confirm_link_share_maybe_revoked']());
  });

  it('notes that the evaluation leaves the link claims out when the policy a page follows changes, and only then', async () => {
    showing(planOf());
    const first = mount();
    expect(await text(m['access_plan.impact_excludes_link_claim_retirement']())).toBeTruthy();
    first.unmount();
    showing(planOf({ details: detailsOf({ diff: pageDiff({ policyState: { before: 'explicit', after: 'explicit' } }) }) }));
    mount();
    await text('/target/page');
    expect(screen.queryByText(m['access_plan.impact_excludes_link_claim_retirement']())).toBeNull();
  });
});

describe('AccessChangePlanReview review and approval', () => {
  it('never reviews on its own; Review is the only call, and approval needs every confirmation', async () => {
    showing(planOf());
    const view = mount();
    await screen.findByRole('button', { name: m['access_plan.review_button']() });
    view.remount();
    expect(postReview).not.toHaveBeenCalled();
    expect(postApprove).not.toHaveBeenCalled();

    postReview.mockResolvedValue(wire(200, reviewBody()));
    showing(approvable());
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.review_button']() }));
    await waitFor(() => expect(postReview).toHaveBeenCalledTimes(1));

    const approve = await screen.findByRole('button', { name: m['access_plan.approve_button']() });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(m['access_plan.ack_scope_expands']()));
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(m['access_plan.ack_inheritance_changes']()));
    expect((approve as HTMLButtonElement).disabled).toBe(false);

    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(approve);
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(1));
    expect(postApprove.mock.calls[0][0].json).toEqual({
      digest: 'digest-1',
      reviewId: REVIEW_ID,
      acknowledgements: expect.arrayContaining(['scope-expands', 'inheritance-changes']),
    });
    expect(postReview).toHaveBeenCalledTimes(1);
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('uses the review response names until the status arrives, then the status details', async () => {
    showing(planOf());
    mount();
    postReview.mockResolvedValue(wire(200, reviewBody()));
    let release: (value: unknown) => void = () => {};
    getStatus.mockReturnValue(new Promise((resolve) => (release = resolve)));
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    expect(await text('/review/path')).toBeTruthy();
    release(wire(200, approvable()));
    await waitFor(() => expect(screen.queryByText('/review/path', { exact: false })).toBeNull());
    expect(screen.getByText('/target/page', { exact: false })).toBeTruthy();
  });

  it('disables approval and explains why when the plan is not approvable or has no changes', async () => {
    showing(approvable({ details: detailsOf({ approvable: false, impact: impactOf({ blockers: [{ code: 'IMPACT_INCOMPLETE', limit: 'pages' }] }) }) }));
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    const approve = (await screen.findByRole('button', { name: m['access_plan.approve_button']() })) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByText(m['access_plan.blocker_impact_incomplete']({ limit: 'pages' }))).toBeTruthy();
  });

  it('says a provider manages the Role when that is what blocks the plan', async () => {
    const blockers = [
      { code: 'ROLE_OWNED' as const, provider: 'discord' },
      { code: 'ROLE_OWNERSHIP_CONFLICT' as const, providers: ['discord', 'other'] },
    ];
    showing(approvable({ details: detailsOf({ approvable: false, impact: impactOf({ blockers }) }) }));
    mount();
    expect(await text(m['access_plan.blocker_role_owned']({ provider: 'discord' }))).toBeTruthy();
    expect(await text(m['access_plan.blocker_role_ownership_conflict']({ providers: 'discord, other' }))).toBeTruthy();
  });

  it('says there is nothing to change when hasChanges is false', async () => {
    showing(approvable({ details: detailsOf({ hasChanges: false, approvable: false }) }));
    mount();
    expect(await text(m['access_plan.no_changes']())).toBeTruthy();
  });

  it('does not keep a review whose acknowledgement is unknown, and shows the failure', async () => {
    showing(planOf());
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: ['made-up'] })));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    expect(await text(m['access_plan.unknown_schema']({ op: m['access_plan.op_review']() }))).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
    expect(screen.getByRole('button', { name: m['access_plan.review_button']() })).toBeTruthy();
  });

  it('clears the confirmations when the review goes stale and asks to review again', async () => {
    showing(approvable());
    postReview.mockResolvedValue(wire(200, reviewBody()));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    fireEvent.click(await screen.findByLabelText(m['access_plan.ack_scope_expands']()));
    postApprove.mockResolvedValue(refusal(409, 'REVIEW_STALE'));
    showing(planOf());
    fireEvent.click(screen.getByLabelText(m['access_plan.ack_inheritance_changes']()));
    fireEvent.click(screen.getByRole('button', { name: m['access_plan.approve_button']() }));
    expect(await text(m['access_plan.refused_heading']({ op: m['access_plan.op_approve'](), code: 'REVIEW_STALE' }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.guide_review_again']())).toBeTruthy();
    expect(screen.queryByLabelText(m['access_plan.ack_scope_expands']())).toBeNull();
    expect(screen.getByRole('button', { name: m['access_plan.review_button']() })).toBeTruthy();
  });

  it('lets a proposer who cannot review reject with the status digest', async () => {
    showing(planOf({ proposerId: ME, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: true } }));
    postReject.mockResolvedValue(wire(200, { planId: ID, state: 'rejected' }));
    mount();
    expect(screen.queryByRole('button', { name: m['access_plan.review_button']() })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.reject_button']() }));
    await waitFor(() => expect(postReject).toHaveBeenCalledTimes(1));
    expect(postReject.mock.calls[0][0].json).toEqual({ digest: 'digest-1' });
    expect(postReview).not.toHaveBeenCalled();
    expect(postCreate).not.toHaveBeenCalled();
  });
});

describe('AccessChangePlanReview guidance', () => {
  const finished = (state: string, over: Record<string, unknown> = {}) =>
    planOf({ state, capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false }, ...over });
  const failed = (failureCode: string | null, operationFailureCode: string | null = null) =>
    finished('failed', { execution: executionOf({ outcome: 'failed', failureCode, operationFailureCode }) });

  it('explains a command-rejected failure with the operation code', async () => {
    showing(failed('command-rejected', 'role-protected'));
    mount();
    expect(await text(m['access_plan.guide_command_rejected']())).toBeTruthy();
    expect(screen.getByText(/role-protected/)).toBeTruthy();
  });

  it('explains approver-loses-manage, recovery-closed and an unknown reason', async () => {
    showing(failed('approver-loses-manage', 'caller-loses-manage'));
    const first = mount();
    expect(await text(m['access_plan.guide_approver_loses_manage']())).toBeTruthy();
    expect(screen.getByText(/caller-loses-manage/)).toBeTruthy();
    first.unmount();

    showing(failed('recovery-closed'));
    const second = mount();
    expect(await text(m['access_plan.guide_recovery_closed']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.guide_repropose'](), { exact: false })).toBeNull();
    second.unmount();

    showing(failed(null));
    mount();
    expect(await text(m['access_plan.failed_unknown']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.guide_failure_unknown']())).toBeTruthy();
  });

  it('guides stale plans by reason, and expired and rejected plans', async () => {
    showing(finished('stale', { staleReason: 'no-actionable-manager' }));
    const a = mount();
    expect(await text(m['access_plan.stale_no_actionable_manager']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.guide_repropose'](), { exact: false })).toBeNull();
    a.unmount();

    showing(finished('stale', { staleReason: 'evidence-changed' }));
    const b = mount();
    expect(await text(m['access_plan.stale_evidence_changed']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.guide_repropose']())).toBeTruthy();
    b.unmount();

    showing(finished('stale', { staleReason: 'restore-source-conflict' }));
    const c = mount();
    expect(await text(m['access_plan.stale_restore_source_conflict']())).toBeTruthy();
    c.unmount();

    showing(finished('expired'));
    const d = mount();
    expect(await text(m['access_plan.expired_note']())).toBeTruthy();
    d.unmount();

    showing(finished('rejected'));
    mount();
    expect(await text(m['access_plan.rejected_note']())).toBeTruthy();
  });

  it('points a truncated evaluation at a narrower target', async () => {
    showing(approvable({ details: detailsOf({ impact: impactOf({ truncated: true, complete: false }) }) }));
    mount();
    expect(await text(m['access_plan.truncated_guidance']())).toBeTruthy();
  });

  it('shows applied and superseded completions', async () => {
    showing(finished('completed', { execution: executionOf({ outcome: 'applied-then-superseded' }) }));
    mount();
    expect(await text(m['access_plan.completed_superseded']())).toBeTruthy();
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
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    postApprove.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.approve_button']() }));
    const resend = await screen.findByRole('button', { name: m['access_plan.resend_button']() });
    expect(screen.getByText(m['access_plan.unknown_transport']({ op: m['access_plan.op_approve']() }))).toBeTruthy();

    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(resend);
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(2));
    expect(postApprove.mock.calls[1][0].json).toEqual(postApprove.mock.calls[0][0].json);
    view.unmount();

    showing(approvable());
    mount();
    await screen.findByRole('button', { name: m['access_plan.review_button']() });
    expect(screen.queryByRole('button', { name: m['access_plan.resend_button']() })).toBeNull();
  });
});

describe('AccessChangePlanReview actor binding', () => {
  it('drops the held review when the actor changes and reads the new actor status', async () => {
    showing(approvable({ details: detailsOf({ impact: impactOf({ countsVisibility: 'admin', counts: { ...counts, usersGainingRead: 43 } }) }) }));
    postReview.mockResolvedValue(wire(200, reviewBody()));
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    await screen.findByRole('button', { name: m['access_plan.approve_button']() });

    useAuth.mockReturnValue({ user: { id: '9'.repeat(24) } });
    showing(planOf({ details: detailsOf() }));
    view.remount();
    expect(await screen.findByText(m['access_plan.counts_hidden']())).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
    expect(screen.queryByLabelText(m['access_plan.ack_scope_expands']())).toBeNull();
    expect(screen.queryByText(m['access_plan.count_users_gaining_read']({ n: 43 }))).toBeNull();
  });

  it('keeps the body on a refused write and hides it when the re-read says denied', async () => {
    showing(approvable());
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    postApprove.mockResolvedValue(refusal(403, 'PAGE_NOT_GRANTED'));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.review_button']() }));
    fireEvent.click(await screen.findByRole('button', { name: m['access_plan.approve_button']() }));
    expect(await text(m['access_plan.refused_heading']({ op: m['access_plan.op_approve'](), code: 'PAGE_NOT_GRANTED' }))).toBeTruthy();
    expect(screen.getByText('/target/page', { exact: false })).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['access_plan.approve_button']() })).toBeNull();
  });
});

const caps = (over: Record<string, boolean> = {}) => ({ canReview: false, canApprove: false, canResume: false, canReject: false, ...over });
const label = {
  review: () => m['access_plan.review_button'](),
  approve: () => m['access_plan.approve_button'](),
  reject: () => m['access_plan.reject_button'](),
  resume: () => m['access_plan.resume_button'](),
  resend: () => m['access_plan.resend_button'](),
  reload: () => m['access_plan.reload'](),
};
const button = (name: string) => screen.queryByRole('button', { name });
const refusedHeading = (op: 'review' | 'approve' | 'resume' | 'reject', code: string) =>
  m['access_plan.refused_heading']({ op: m[`access_plan.op_${op}`](), code });
const reviewThenTick = async (acks: string[] = []) => {
  fireEvent.click(await screen.findByRole('button', { name: label.review() }));
  await screen.findByRole('button', { name: label.approve() });
  for (const ack of acks) fireEvent.click(await screen.findByLabelText(ack));
};

describe('AccessChangePlanReview recovery branches', () => {
  it('drops the review on NO_ACTIONABLE_MANAGER and shows the re-read stale guidance without a review button', async () => {
    showing(approvable());
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    postApprove.mockResolvedValue(refusal(422, 'NO_ACTIONABLE_MANAGER'));
    mount();
    await reviewThenTick();
    showing(planOf({ state: 'stale', staleReason: 'no-actionable-manager', capabilities: caps() }));
    fireEvent.click(await screen.findByRole('button', { name: label.approve() }));
    expect(await text(refusedHeading('approve', 'NO_ACTIONABLE_MANAGER'))).toBeTruthy();
    expect(await text(m['access_plan.stale_no_actionable_manager']())).toBeTruthy();
    expect(button(label.review())).toBeNull();
    expect(button(label.approve())).toBeNull();
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('drops the review on NO_CHANGES, returns to the review button and keeps approval disabled', async () => {
    showing(approvable());
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    postApprove.mockResolvedValue(refusal(422, 'NO_CHANGES'));
    mount();
    await reviewThenTick();
    showing(planOf({ details: detailsOf({ hasChanges: false, approvable: false }) }));
    fireEvent.click(await screen.findByRole('button', { name: label.approve() }));
    expect(await text(refusedHeading('approve', 'NO_CHANGES'))).toBeTruthy();
    expect(await text(m['access_plan.no_changes']())).toBeTruthy();
    expect(await screen.findByRole('button', { name: label.review() })).toBeTruthy();
    expect(button(label.approve())).toBeNull();
  });

  it('keeps the held review for a re-approval after IMPACT_INCOMPLETE on approve', async () => {
    showing(approvable());
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    postApprove.mockResolvedValue(refusal(422, 'IMPACT_INCOMPLETE'));
    mount();
    await reviewThenTick();
    fireEvent.click(await screen.findByRole('button', { name: label.approve() }));
    expect(await text(m['access_plan.guide_impact_incomplete']())).toBeTruthy();
    const again = (await screen.findByRole('button', { name: label.approve() })) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    postApprove.mockResolvedValue(wire(200, approvable({ state: 'completed', execution: executionOf({ outcome: 'applied' }) })));
    fireEvent.click(again);
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(2));
    expect(postApprove.mock.calls[1][0].json.reviewId).toBe(REVIEW_ID);
  });

  it('lets the review be asked again after IMPACT_INCOMPLETE, IMPACT_BUSY with retryAt on review', async () => {
    showing(planOf());
    postReview.mockResolvedValue(wire(422, { error: { code: 'IMPACT_INCOMPLETE', message: 'x' } }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: label.review() }));
    expect(await text(m['access_plan.guide_impact_incomplete']())).toBeTruthy();
    expect(button(label.approve())).toBeNull();
    postReview.mockResolvedValue(wire(503, { error: { code: 'IMPACT_BUSY', message: 'x', details: { retryAt: '2026-01-01T00:09:00.000Z' } } }));
    fireEvent.click(screen.getByRole('button', { name: label.review() }));
    expect(await text(m['access_plan.retry_at']({ at: '2026-01-01T00:09:00.000Z' }))).toBeTruthy();
    expect(screen.queryByText(m['access_plan.guide_impact_incomplete']())).toBeNull();
    expect(postReview).toHaveBeenCalledTimes(2);
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('shows a 409 PLAN_STALE refusal of reject and the re-read stale state', async () => {
    showing(planOf({ capabilities: caps({ canReject: true }) }));
    postReject.mockResolvedValue(refusal(409, 'PLAN_STALE'));
    mount();
    showing(planOf({ state: 'stale', staleReason: 'evidence-changed', capabilities: caps() }));
    fireEvent.click(await screen.findByRole('button', { name: label.reject() }));
    expect(await text(refusedHeading('reject', 'PLAN_STALE'))).toBeTruthy();
    expect(await text(m['access_plan.stale_evidence_changed']())).toBeTruthy();
    expect(button(label.reject())).toBeNull();
    expect(postCreate).not.toHaveBeenCalled();
  });

  it('does not hold a review response that fails the schema and keeps the review button', async () => {
    showing(planOf());
    const { reviewId: _dropped, ...broken } = reviewBody();
    postReview.mockResolvedValue(wire(200, broken));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: label.review() }));
    expect(await text(m['access_plan.unknown_schema']({ op: m['access_plan.op_review']() }))).toBeTruthy();
    expect(button(label.approve())).toBeNull();
    expect(screen.queryByText('/review/path', { exact: false })).toBeNull();
    expect(button(label.review())).toBeTruthy();
  });
});

describe('AccessChangePlanReview buttons by capabilities', () => {
  it('shows exactly the buttons the capabilities allow', async () => {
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
    await text(m['access_plan.state_proposed']());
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
    await screen.findAllByText(m['access_plan.state_executing']());
    expect(button(label.resume())).toBeNull();
  });

  it('keeps the buttons focusable plain buttons', async () => {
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
  it('names a membership change from userNames and roleNames, and shows a restore source', async () => {
    showing(
      planOf({
        restoreOfOperationId: '7'.repeat(24),
        details: detailsOf({
          command: { kind: 'membership.add', roleId: ROLE, userId: USER },
          diff: { kind: 'membership', userId: USER, roleId: ROLE, roleIds: { before: [], after: [ROLE] } },
        }),
      }),
    );
    mount();
    expect(await text(m['access_plan.restore_of']({ id: '7'.repeat(24) }))).toBeTruthy();
    expect(
      screen.getByText(
        m['access_plan.target_user']({ name: 'Alice (@alice)', id: USER }) + ' / ' + m['access_plan.target_role']({ name: 'Editors', id: ROLE }),
      ),
    ).toBeTruthy();
    expect(screen.getAllByText('Editors').length).toBeGreaterThan(0);
  });

  it('names a deleted user by the shared label only, without a name or @username, and an unknown one by its id', async () => {
    const GONE = 'c'.repeat(24);
    const label = m['users.deleted_user']();
    showing(
      planOf({
        details: {
          ...detailsOf({
            command: { kind: 'membership.add', roleId: ROLE, userId: GONE },
            diff: { kind: 'membership', userId: GONE, roleId: ROLE, roleIds: { before: [], after: [ROLE] } },
          }),
          userNames: { [GONE]: { name: '', username: '', deleted: true } },
        },
      }),
    );
    mount();
    expect(
      await text(m['access_plan.target_user']({ name: label, id: GONE }) + ' / ' + m['access_plan.target_role']({ name: 'Editors', id: ROLE })),
    ).toBeTruthy();
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it('keeps the policy-user pair and the page-user pair apart for an admin', async () => {
    showing(
      planOf({
        details: detailsOf({
          impact: impactOf({
            countsVisibility: 'admin',
            counts: { ...counts, policyUserPairsLosingRead: 5, pageUserPairsLosingRead: 9 },
            displayTruncated: false,
            hiddenCount: 0,
          }),
        }),
      }),
    );
    mount();
    expect(await text(m['access_plan.count_policy_user_pairs_losing_read']({ n: 5 }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.count_page_user_pairs_losing_read']({ n: 9 }))).toBeTruthy();
  });

  it('notes that a 50-page list is cut even though the evaluation is complete', async () => {
    const pages = Array.from({ length: 50 }, (_, index) => ({ pageId: index.toString(16).padStart(24, '0'), path: `/many/page-${index}` }));
    showing(planOf({ details: detailsOf({ impact: impactOf({ pages, hiddenCount: 0, displayTruncated: true, complete: true, truncated: false }) }) }));
    mount();
    expect(await text('/many/page-49')).toBeTruthy();
    expect(screen.getByText(m['access_plan.pages_display_truncated']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.impact_complete']())).toBeTruthy();
    expect(screen.queryByText(m['access_plan.truncated_guidance']())).toBeNull();
  });

  it('shows the evaluation time of the review response, then of the status that follows it, with the reviewed counts', async () => {
    const admin = (n: number, evaluatedAt: string) =>
      impactOf({ countsVisibility: 'admin', counts: { ...counts, usersGainingRead: n }, evaluatedAt, displayTruncated: false, hiddenCount: 0 });
    showing(planOf({ details: detailsOf({ impact: admin(3, '2026-01-01T00:00:00.000Z') }) }));
    postReview.mockResolvedValue(wire(200, reviewBody({ impact: admin(43, '2026-01-01T00:30:00.000Z') })));
    mount();
    expect(await text(m['access_plan.count_users_gaining_read']({ n: 3 }))).toBeTruthy();
    let release: (value: unknown) => void = () => {};
    getStatus.mockReturnValue(new Promise((resolve) => (release = resolve)));
    fireEvent.click(await screen.findByRole('button', { name: label.review() }));
    expect(await text(m['access_plan.impact_evaluated_at']({ at: '2026-01-01T00:30:00.000Z' }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.count_users_gaining_read']({ n: 43 }))).toBeTruthy();
    release(wire(200, approvable({ details: detailsOf({ impact: admin(43, '2026-01-01T00:30:00.000Z') }) })));
    await waitFor(() => expect(screen.queryByText('/review/path', { exact: false })).toBeNull());
    expect(screen.getByText(m['access_plan.count_users_gaining_read']({ n: 43 }))).toBeTruthy();
    expect(screen.getByText(m['access_plan.impact_evaluated_at']({ at: '2026-01-01T00:30:00.000Z' }))).toBeTruthy();
    expect(screen.queryByText(m['access_plan.count_users_gaining_read']({ n: 3 }))).toBeNull();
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
    expect(await text('/target/page')).toBeTruthy();
    getStatus.mockResolvedValue(refusal(503, 'UNAVAILABLE'));
    fireEvent.click(screen.getByRole('button', { name: label.reload() }));
    expect(await text(m['access_plan.transient_read_failed']())).toBeTruthy();
    expect(screen.getByText('/target/page', { exact: false })).toBeTruthy();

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
    expect(await text('/target/page')).toBeTruthy();
  });

  it('does not show details after a 403 when a fresh mount reads a 503', async () => {
    showing(executingPlan());
    const first = mount();
    expect(await text('/target/page')).toBeTruthy();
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
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    postApprove.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    mount();
    await reviewThenTick();
    getStatus.mockResolvedValue(refusal(404, 'NOT_FOUND'));
    fireEvent.click(await screen.findByRole('button', { name: label.approve() }));
    expect(await text(m['access_plan.denied']())).toBeTruthy();
    expect(screen.queryByText('/target/page', { exact: false })).toBeNull();
    expect(button(label.approve())).toBeNull();
  });

  it('ignores an approve answer that arrives after switching to another actor', async () => {
    const B = '9'.repeat(24);
    showing(
      approvable({
        details: detailsOf({
          impact: impactOf({ countsVisibility: 'admin', counts: { ...counts, usersGainingRead: 43 }, evaluatedAt: '2026-01-01T00:30:00.000Z' }),
        }),
      }),
    );
    postReview.mockResolvedValue(wire(200, reviewBody({ requiredAcknowledgements: [] })));
    let answer: (value: unknown) => void = () => {};
    postApprove.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = mount();
    await reviewThenTick();
    fireEvent.click(await screen.findByRole('button', { name: label.approve() }));
    await waitFor(() => expect(postApprove).toHaveBeenCalledTimes(1));
    expect(view.client.getQueryData(accessChangePlanKeys.detail(ME, ID))).toBeTruthy();

    useAuth.mockReturnValue({ user: { id: B } });
    showing(planOf({ details: detailsOf({ impact: impactOf({ evaluatedAt: '2026-01-01T00:00:00.000Z' }) }) }));
    view.remount();
    expect(await text(m['access_plan.counts_hidden']())).toBeTruthy();
    expect(screen.getByText(m['access_plan.impact_evaluated_at']({ at: '2026-01-01T00:00:00.000Z' }))).toBeTruthy();
    expect(screen.queryByText(m['access_plan.count_users_gaining_read']({ n: 43 }))).toBeNull();
    const reads = getStatus.mock.calls.length;
    const bBefore = view.client.getQueryData(accessChangePlanKeys.detail(B, ID));

    answer(refusal(409, 'REVIEW_STALE'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(refusedHeading('approve', 'REVIEW_STALE'), { exact: false })).toBeNull();
    expect(getStatus.mock.calls.length).toBe(reads);
    expect(view.client.getQueryData(accessChangePlanKeys.detail(B, ID))).toBe(bBefore);
  });
});

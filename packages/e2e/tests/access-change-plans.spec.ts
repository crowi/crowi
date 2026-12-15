import type { BrowserContext, Page } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, currentUserIdFromContext, installOwnPolicyViaApi, readAuthorityMode } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * A permission change a token proposes is reviewed and approved on the Web at `/_access-change-plans/{planId}`: the
 * review is a button press, never a page load; a plan is approved by a Web session only; and a plan nobody related to
 * answers 404. These scenarios drive the real web and API processes.
 *
 * Plans exist only under the model authority, so each scenario reads the authority from `/api/app/info` and skips
 * unless it is `model` (the default `pnpm e2e` run starts the legacy authority; `e2e:model` runs this file).
 */

const REVIEW = /^(Review|確認する)$/;
const APPROVE = /^(Approve and run|承認して実行)$/;
const COMPLETED = /(Completed|完了)/;
const APPLIED = /(Applied|適用済み)/;
const STALE = /(Out of date|古くなりました)/;
const STALE_REASON = /(out of date because related settings changed|提案後に関連する設定が変わったため)/;
const MINIMAL_STATUS = /(can no longer see the content of this plan|この plan の内容を表示する権限がありません)/;
const DENIED = /(cannot be shown|この権限変更は表示できません)/;
const LINK_WARNING_TITLE = /(This change affects link sharing|リンク共有に影響する変更です)/;

type Binding = { principalType: 'role' | 'user' | 'linkClaimant'; principalId: string; level: string };

let authority: 'legacy' | 'model' = 'legacy';

test.beforeAll(async () => {
  authority = await readAuthorityMode();
});

function uniquePath(label: string): string {
  return `/e2e/access-change-plans/${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

/** A personal access token that may propose page changes, issued from a Web session (the only place one can be issued). */
async function issueProposerToken(context: BrowserContext): Promise<string> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/me/access-tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `e2e-propose-${Date.now()}`, scopes: ['page-access:propose', 'pages:read'] }),
  });
  if (response.status !== 201) throw new Error(`Failed to issue the proposer token: HTTP ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { token?: string };
  if (!body.token) throw new Error('The token response did not include the plaintext token');
  return body.token;
}

/** Propose a page-policy replacement with a token, and return the plan id and the URL the Web review lives at. */
async function proposeReplace(token: string, pageId: string, bindings: Binding[]): Promise<{ planId: string; reviewPath: string }> {
  const response = await fetch(`${E2E_API_URL}/api/access-change-plans`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `e2e-plan-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    },
    body: JSON.stringify({ command: { kind: 'page-policy.replace', pageId, bindings } }),
  });
  if (response.status !== 201) throw new Error(`Failed to propose the plan: HTTP ${response.status} ${await response.text()}`);
  const plan = (await response.json()) as { planId: string; reviewUrl: string | null };
  const reviewPath = plan.reviewUrl ? new URL(plan.reviewUrl).pathname : `/_access-change-plans/${plan.planId}`;
  expect(reviewPath).toBe(`/_access-change-plans/${plan.planId}`);
  return { planId: plan.planId, reviewPath };
}

async function readPolicy(context: BrowserContext, pageId: string): Promise<{ bindings: Binding[]; expectedRevision: string | null }> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages/${pageId}/access/policy`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error(`Failed to read the access policy of ${pageId}: HTTP ${response.status}`);
  return (await response.json()) as { bindings: Binding[]; expectedRevision: string | null };
}

/** An ordinary Web edit of the page's own policy, the way the permission panel saves it. */
async function replacePolicyViaApi(context: BrowserContext, pageId: string, bindings: Binding[]): Promise<void> {
  const accessToken = await accessTokenFromContext(context);
  const { expectedRevision } = await readPolicy(context, pageId);
  if (!expectedRevision) throw new Error(`The page ${pageId} has no policy of its own to replace`);
  const key = `e2e-edit-${pageId}-${Date.now()}`;
  const body = JSON.stringify({ expectedRevision, bindings });
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await fetch(`${E2E_API_URL}/api/pages/${pageId}/access/policy`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'idempotency-key': key },
      body,
    });
    if (response.status === 200) return;
    if (response.status !== 202) throw new Error(`Failed to replace the access policy of ${pageId}: HTTP ${response.status} ${await response.text()}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The access policy of ${pageId} stayed pending`);
}

async function openReview(page: Page, reviewPath: string): Promise<void> {
  await page.goto(reviewPath);
  await expect(page.getByTestId('access-plan-status')).toBeVisible();
}

/** Press "Review", select every acknowledgement it asks for, and press "Approve and run". */
async function reviewAndApprove(page: Page): Promise<void> {
  await page.getByRole('button', { name: REVIEW }).click();
  const approve = page.getByRole('button', { name: APPROVE });
  await expect(approve).toBeVisible();
  const boxes = page.getByRole('checkbox');
  const count = await boxes.count();
  for (let i = 0; i < count; i++) await boxes.nth(i).check();
  await expect(approve).toBeEnabled();
  await approve.click();
}

test.describe('access change plans', () => {
  test.beforeEach(() => {
    test.skip(authority !== 'model', 'plans exist only under the model authority');
  });

  test('a token proposes, the proposer reviews and approves on the Web, and the plan completes and the policy changes', async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const pageId = await createPageViaApi(userAPage.context(), { path: uniquePath('approve'), body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'read' },
    ]);

    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    await openReview(userAPage, reviewPath);
    // Opening the URL changes nothing: the plan still waits for the explicit review.
    await expect(userAPage.getByRole('button', { name: APPROVE })).toHaveCount(0);
    await reviewAndApprove(userAPage);

    const status = userAPage.getByTestId('access-plan-status');
    await expect(status).toContainText(COMPLETED, { timeout: 30_000 });
    await expect(status).toContainText(APPLIED);
    const policy = await readPolicy(userAPage.context(), pageId);
    expect(policy.bindings.map((entry) => entry.principalId)).toEqual([aId]);
  });

  test("another user who manages the target reviews and approves the proposer's plan", async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const pageId = await createPageViaApi(userAPage.context(), { path: uniquePath('other-approver'), body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'manage' },
    ]);

    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'manage' },
      { principalType: 'linkClaimant', principalId: '*', level: 'read' },
    ]);

    await openReview(userBPage, reviewPath);
    await reviewAndApprove(userBPage);
    await expect(userBPage.getByTestId('access-plan-status')).toContainText(COMPLETED, { timeout: 30_000 });
    const policy = await readPolicy(userAPage.context(), pageId);
    expect(policy.bindings.some((entry) => entry.principalType === 'linkClaimant')).toBe(true);
  });

  test("an approver who loses their own MANAGE confirms it, and afterwards sees only the plan's status", async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const pageId = await createPageViaApi(userAPage.context(), { path: uniquePath('self-loss'), body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'manage' },
    ]);

    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    await openReview(userBPage, reviewPath);
    await reviewAndApprove(userBPage);
    await expect(userBPage.getByText(MINIMAL_STATUS)).toBeVisible({ timeout: 30_000 });
    await expect(userBPage.getByTestId('access-plan-status')).toContainText(COMPLETED);
    const policy = await readPolicy(userAPage.context(), pageId);
    expect(policy.bindings.map((entry) => entry.principalId)).toEqual([aId]);
  });

  test('a plan whose page policy was changed by an ordinary Web edit afterwards is shown as out of date', async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const pageId = await createPageViaApi(userAPage.context(), { path: uniquePath('stale'), body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'read' },
    ]);
    await replacePolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'comment' },
    ]);

    await openReview(userAPage, reviewPath);
    const status = userAPage.getByTestId('access-plan-status');
    // The plan turns stale when the server next evaluates it: on the review press, if the status read has not yet.
    const review = userAPage.getByRole('button', { name: REVIEW });
    if (await review.isVisible()) await review.click();
    await expect(status).toContainText(STALE, { timeout: 30_000 });
    await expect(status).toContainText(STALE_REASON);
    await expect(userAPage.getByRole('button', { name: APPROVE })).toHaveCount(0);
  });

  test('a user with no relation to the plan gets a not-shown view, and the API answers 404', async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const pageId = await createPageViaApi(userAPage.context(), { path: uniquePath('stranger'), body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    const token = await issueProposerToken(userAPage.context());
    const { planId, reviewPath } = await proposeReplace(token, pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'linkClaimant', principalId: '*', level: 'read' },
    ]);

    const bToken = await accessTokenFromContext(userBPage.context());
    const read = await fetch(`${E2E_API_URL}/api/access-change-plans/${planId}`, { headers: { authorization: `Bearer ${bToken}` } });
    expect(read.status).toBe(404);

    await userBPage.goto(reviewPath);
    await expect(userBPage.getByText(DENIED)).toBeVisible();
    await expect(userBPage.getByRole('button', { name: REVIEW })).toHaveCount(0);
    await expect(userBPage.getByRole('button', { name: APPROVE })).toHaveCount(0);
  });

  test('a plan that ends the link share asks again after its acknowledgements, and completes once confirmed', async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const path = uniquePath('link-claims');
    const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Plan\n\nshared body' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'linkClaimant', principalId: '*', level: 'read' },
    ]);
    // Someone joins through the link first, so there is someone the plan would cut off.
    await userAPage.goto(path);
    const shareUrl = await userAPage.getByRole('textbox', { name: /^(Share URL|共有の URL)$/ }).inputValue();
    await userBPage.goto(shareUrl);
    await expect(userBPage.getByText('shared body')).toBeVisible();
    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    await openReview(userAPage, reviewPath);
    await userAPage.getByRole('button', { name: REVIEW }).click();
    const approve = userAPage.getByRole('button', { name: APPROVE });
    await expect(approve).toBeVisible();
    const boxes = userAPage.getByRole('checkbox');
    const count = await boxes.count();
    for (let i = 0; i < count; i++) await boxes.nth(i).check();
    await approve.click();

    const dialog = userAPage.getByRole('alertdialog');
    await expect(dialog.getByText(LINK_WARNING_TITLE)).toBeVisible();
    await dialog.getByRole('button', { name: APPROVE }).click();
    await expect(userAPage.getByTestId('access-plan-status')).toContainText(COMPLETED, { timeout: 30_000 });
    const policy = await readPolicy(userAPage.context(), pageId);
    expect(policy.bindings.map((entry) => entry.principalType)).toEqual(['user']);
  });
});

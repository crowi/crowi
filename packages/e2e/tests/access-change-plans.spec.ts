import type { BrowserContext, Locator, Page } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, currentUserIdFromContext, installOwnPolicyViaApi, readAuthorityMode } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { markUserDeleted } from '../src/db';
import { expect, test } from '../src/fixtures';

/**
 * A permission change a token proposes is reviewed and approved on the Web at `/_access-change-plans/{planId}`: the
 * review is taken on arrival and again on approval; a plan is approved by a Web session only; and a plan nobody related
 * to answers 404. These scenarios drive the real web and API processes.
 *
 * Plans exist only under the model authority, so each scenario reads the authority from `/api/app/info` and skips
 * unless it is `model` (the default `pnpm e2e` run starts the legacy authority; `e2e:model` runs this file).
 */

const APPROVE = /^(Approve and run|承認して実行)$/;
const COMPLETED = /(Completed|完了|Changed the permissions|権限を変えました)/;
const APPLIED = /(Applied|適用済み)/;
const STALE = /(Things changed after this was proposed|提案の後で状況が変わった)/;
const STALE_REASON = /(The page or its permissions changed after this was proposed|対象のページや権限が、提案の後で変わりました)/;
const MINIMAL_STATUS = /(do not have permission to see the content of this proposal|この提案の内容を見る権限がありません)/;
const DENIED = /(cannot be shown|この権限変更は表示できません)/;
const REJECT = /^(Reject|拒否)$/;
const REJECTED = /(Rejected\. Nothing was changed|拒否しました。何も変更していません)/;
const BELL = /^(Notifications|通知)$/;
const WAITING = /(Waiting for approval|承認待ち): /;
const DELETED_USER = /(Deleted user|削除されたユーザー)/;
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
async function issueProposerToken(context: BrowserContext, scopes: string[] = ['page-access:propose', 'pages:read']): Promise<string> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/me/access-tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `e2e-propose-${Date.now()}`, scopes }),
  });
  if (response.status !== 201) throw new Error(`Failed to issue the proposer token: HTTP ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { token?: string };
  if (!body.token) throw new Error('The token response did not include the plaintext token');
  return body.token;
}

/** Propose a page-policy replacement with a token, and return the plan id and the URL the Web review lives at. */
async function proposeReplace(token: string, pageId: string, bindings: Binding[]): Promise<{ planId: string; reviewPath: string }> {
  return propose(token, { kind: 'page-policy.replace', pageId, bindings });
}

async function propose(token: string, command: Record<string, unknown>): Promise<{ planId: string; reviewPath: string }> {
  const response = await fetch(`${E2E_API_URL}/api/access-change-plans`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `e2e-plan-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    },
    body: JSON.stringify({ command }),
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

/** Wait for the review the screen takes on arrival, tick the confirmation when there is one, and press "Approve and run". */
async function reviewAndApprove(page: Page): Promise<void> {
  const approve = page.getByRole('button', { name: APPROVE });
  const box = page.getByRole('checkbox');
  // The button holds its place, disabled, while the review runs; the review has arrived once there is a confirmation to tick or the button can be pressed.
  await expect(box.or(approve.and(page.locator('button:enabled')))).toBeVisible();
  if ((await box.count()) > 0) await box.check();
  await expect(approve).toBeEnabled();
  await approve.click();
}

/** Move the focus with Tab alone until it reaches `target`. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  for (let presses = 0; presses < 100; presses++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab never reached the target');
}

/** Nothing inside `<main>` reaches past the viewport, and the document does not scroll sideways. */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const outside = [...document.querySelectorAll('main *')].filter((element) => element.getBoundingClientRect().right > width + 1);
    return { scroll: document.documentElement.scrollWidth - width, outside: outside.slice(0, 5).map((element) => element.outerHTML.slice(0, 120)) };
  });
  expect(overflow).toEqual({ scroll: 0, outside: [] });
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
    // The review taken on arrival finds the change and turns the plan stale.
    const status = userAPage.getByTestId('access-plan-status');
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
    await reviewAndApprove(userAPage);

    const dialog = userAPage.getByRole('alertdialog');
    await expect(dialog.getByText(LINK_WARNING_TITLE)).toBeVisible();
    // The dialog is answered from the keyboard.
    await tabTo(userAPage, dialog.getByRole('button', { name: APPROVE }));
    await userAPage.keyboard.press('Enter');
    await expect(userAPage.getByTestId('access-plan-status')).toContainText(COMPLETED, { timeout: 30_000 });
    const policy = await readPolicy(userAPage.context(), pageId);
    expect(policy.bindings.map((entry) => entry.principalType)).toEqual(['user']);
  });

  test('a token proposal shows on the bell, opens from there, and leaves the count once approved', async ({ userAPage, userBPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const path = uniquePath('bell');
    const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userAPage.context(), pageId, [
      { principalType: 'user', principalId: aId, level: 'manage' },
      { principalType: 'user', principalId: bId, level: 'read' },
    ]);
    const accessToken = await accessTokenFromContext(userAPage.context());
    const cleared = await fetch(`${E2E_API_URL}/api/notifications/read`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } });
    expect(cleared.status).toBe(200);
    const token = await issueProposerToken(userAPage.context());
    const { reviewPath } = await proposeReplace(token, pageId, [{ principalType: 'user', principalId: aId, level: 'manage' }]);

    await userAPage.goto('/');
    const bell = userAPage.getByRole('button', { name: BELL });
    await expect(bell).toContainText('1');
    await bell.click();
    await userAPage.getByRole('button', { name: WAITING }).filter({ hasText: path }).click();
    await expect(userAPage).toHaveURL(new RegExp(`${reviewPath}$`));
    await reviewAndApprove(userAPage);

    await expect(userAPage.getByTestId('access-plan-status')).toContainText(COMPLETED, { timeout: 30_000 });
    await expect(bell).not.toContainText('1');
  });

  test('folders, the confirmation, approval and rejection all work from the keyboard', async ({ userBPage, userAPage }) => {
    const aId = await currentUserIdFromContext(userAPage.context());
    const bId = await currentUserIdFromContext(userBPage.context());
    const path = uniquePath('keyboard');
    const pageId = await createPageViaApi(userBPage.context(), { path, body: '# Plan\n\nbody' });
    await installOwnPolicyViaApi(userBPage.context(), pageId, [
      { principalType: 'user', principalId: bId, level: 'manage' },
      { principalType: 'user', principalId: aId, level: 'read' },
    ]);
    // Three pages in one folder, so that the folder starts closed.
    for (const child of ['sub/one', 'sub/two', 'sub/three']) await createPageViaApi(userBPage.context(), { path: `${path}/${child}`, body: '# child' });
    const token = await issueProposerToken(userBPage.context());
    const bindings: Binding[] = [{ principalType: 'user', principalId: bId, level: 'manage' }];

    const rejected = await proposeReplace(token, pageId, bindings);
    await openReview(userBPage, rejected.reviewPath);
    await tabTo(userBPage, userBPage.getByRole('button', { name: REJECT }));
    await userBPage.keyboard.press('Enter');
    await expect(userBPage.getByTestId('access-plan-status')).toContainText(REJECTED);

    const approved = await proposeReplace(token, pageId, bindings);
    await openReview(userBPage, approved.reviewPath);
    const child = userBPage.getByRole('link', { name: 'three' });
    await expect(child).toBeHidden();
    await tabTo(userBPage, userBPage.locator('summary').filter({ hasText: 'sub/' }));
    await userBPage.keyboard.press('Enter');
    await expect(child).toBeVisible();
    const box = userBPage.getByRole('checkbox');
    await tabTo(userBPage, box);
    await userBPage.keyboard.press('Space');
    await expect(box).toBeChecked();
    await tabTo(userBPage, userBPage.getByRole('button', { name: APPROVE }));
    await userBPage.keyboard.press('Enter');
    await expect(userBPage.getByTestId('access-plan-status')).toContainText(COMPLETED, { timeout: 30_000 });
  });

  test('a long Role name, a long path and a deleted user stay within 320px in the dark', async ({ adminPage }) => {
    const adminId = await currentUserIdFromContext(adminPage.context());
    const email = `access-plan-deleted-${Date.now()}@example.com`;
    const accessToken = await accessTokenFromContext(adminPage.context());
    const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
    const invited = await fetch(`${E2E_API_URL}/api/admin/users/invite`, { method: 'POST', headers, body: JSON.stringify({ emailList: [email] }) });
    const goneId = ((await invited.json()) as { results: Array<{ userId?: string }> }).results[0]?.userId;
    if (!goneId) throw new Error(`Failed to invite the user to delete: HTTP ${invited.status}`);
    const activated = await fetch(`${E2E_API_URL}/api/admin/users/${goneId}/status/active`, { method: 'PUT', headers });
    expect(activated.status).toBe(200);

    const pageId = await createPageViaApi(adminPage.context(), { path: uniquePath(`narrow-${'x'.repeat(180)}`), body: '# Plan' });
    await installOwnPolicyViaApi(adminPage.context(), pageId, [
      { principalType: 'user', principalId: adminId, level: 'manage' },
      { principalType: 'user', principalId: goneId, level: 'read' },
    ]);
    await markUserDeleted(goneId);

    const token = await issueProposerToken(adminPage.context(), ['page-access:propose', 'pages:read', 'roles:propose', 'roles:read']);
    const page = await proposeReplace(token, pageId, [{ principalType: 'user', principalId: adminId, level: 'manage' }]);
    const role = await propose(token, { kind: 'role.create', values: { displayName: `${Date.now()}`.padEnd(256, 'r') } });

    await adminPage.setViewportSize({ width: 320, height: 700 });
    await adminPage.emulateMedia({ colorScheme: 'dark' });
    await openReview(adminPage, page.reviewPath);
    await expect(adminPage.locator('html')).toHaveClass(/dark/);
    await expect(adminPage.getByRole('button', { name: APPROVE })).toBeVisible();
    await expect(adminPage.getByText(DELETED_USER).first()).toBeVisible();
    await expectNoHorizontalOverflow(adminPage);

    await openReview(adminPage, role.reviewPath);
    await expect(adminPage.getByRole('button', { name: APPROVE })).toBeVisible();
    await expectNoHorizontalOverflow(adminPage);

    await adminPage.goto('/_notifications');
    await expect(adminPage.getByRole('button', { name: WAITING }).first()).toBeVisible();
    await expectNoHorizontalOverflow(adminPage);
  });
});

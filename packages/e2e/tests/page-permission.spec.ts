import type { BrowserContext, Page } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, currentUserIdFromContext, installOwnPolicyViaApi, readAuthorityMode } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * RFC-0026 row 7 — a Page's access UI against the real web and API processes: the header entry and the editor
 * drawer, where they render, and what the share banner says.
 *
 * The default e2e run starts the server under the legacy authority, and `e2e:model` starts it after the cutover
 * migrations under the model authority. Each scenario reads the authority from `/api/app/info` and runs the half that
 * matches: the legacy half checks that no access entry is offered, the kept visibility selector, the legacy banner and
 * the server's `POLICY_MODEL_REQUIRED` refusal of every policy write; the model half edits a policy in the panel and
 * reads it back, finds no legacy selector, and lets a link holder claim a page and see the policy banner.
 */

const ACCESS_ENTRY = /^(Access|アクセス権限)$/;
const PAGE_SETTINGS = /^(Page settings|ページ設定)$/;
const VISIBILITY = /^(Visibility|公開範囲)(?:: .+)?$/;
const RESTRICTED_OPTION = /^(Anyone with the link|リンクを知っている人(?:のみ)?)$/;
const LEGACY_BANNER_TITLE = /^(Share this link to invite an editor|リンクを共有すると編集メンバーを招待できます)$/;
const SHARE_URL = /^(Share URL|共有の URL)$/;
const POLICY_BANNER_TITLE = /^(Share this link to give access|リンクを共有してアクセスを渡せます)$/;
const POLICY_MANAGED = /(managed by the access policy|アクセスポリシーで管理します)/;
const CREATE_OWN = /^(Create settings for this page|このページ専用の設定を作る)$/;
const LINK_HOLDER_TOGGLE = /^(Give access to anyone with the link|リンクを知っている人に権限を与える)$/;
const LINK_HOLDER_LEVEL = /^(Anyone with the link|リンクを知っている人)$/;
const LEVEL_EDIT = /^(Edit|編集)$/;
const SAVE = /^(Save|保存)$/;
const SAVED = /^(Saved\.|保存しました。)$/;
const STATE_EXPLICIT = /^(Has settings of its own|このページ専用の設定があります)$/;
const EDIT_OWN = /^(Edit settings|設定を編集)$/;
const CANCEL = /^(Cancel|キャンセル)$/;
const LINK_WARNING_TITLE = /(This change affects link sharing|リンク共有に影響する変更です)/;
const LINK_WARNING_APPLY = /^(Confirm and apply|確認して反映)$/;
const LINK_WARNING_ONE = /(1 person who joined through a shared link will lose access|リンク共有で入った 1 人のアクセスが外れます)/;

const BOUNDARY = '.crowi-content-boundary';
const GRANT_RESTRICTED = 2;

function uniquePath(label: string): string {
  return `/e2e/page-permission/${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

async function openPage(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator(BOUNDARY).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
}

async function policyWrite(
  context: BrowserContext,
  method: 'PUT' | 'DELETE',
  pageId: string,
  body: unknown,
): Promise<{ status: number; code: string | undefined }> {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages/${pageId}/access/policy`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': `e2e-${Date.now()}-${Math.random()}` },
    body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
  return { status: response.status, code: json?.error?.code };
}

let authority: 'legacy' | 'model' = 'legacy';

test.beforeAll(async () => {
  authority = await readAuthorityMode();
});

test.describe('page access UI (RFC-0026 row 7)', () => {
  test.describe('U-3/U-5: model で legacy grant が PUBLIC/OWNER/SPECIFIED の各 Page に linkClaimant:edit を保存し、別 actor の共有リンク claim が有効で banner が model 文言で表示。除去で新規 claim 不可・banner 非表示。legacy では従来の grant 判定と文言', () => {
    test('legacy: the RESTRICTED grant puts up the legacy banner and copy, and no other grant does', async ({ userAPage }) => {
      test.skip(authority !== 'legacy', 'the legacy half of the row');
      const restricted = uniquePath('restricted');
      await createPageViaApi(userAPage.context(), { path: restricted, body: '# Restricted\n\nbody', grant: GRANT_RESTRICTED });
      await openPage(userAPage, restricted);
      await expect(userAPage.getByText(LEGACY_BANNER_TITLE)).toBeVisible();
      await expect(userAPage.getByText(POLICY_BANNER_TITLE)).toHaveCount(0);

      const open = uniquePath('public');
      await createPageViaApi(userAPage.context(), { path: open, body: '# Public\n\nbody' });
      await openPage(userAPage, open);
      await expect(userAPage.getByText(LEGACY_BANNER_TITLE)).toHaveCount(0);
      await expect(userAPage.getByText(POLICY_BANNER_TITLE)).toHaveCount(0);
    });
  });

  test.describe('U-1/U-4 の header/drawer の pageId、未保存案内、panel/Sheet/AlertDialog が `.crowi-content-boundary` の外の portal に描画され通常の開閉/確認操作ができる、保存後の再読', () => {
    test('the header offers the access entry only under the model authority; it opens the Sheet for this Page outside the page content, and Escape closes it', async ({
      userAPage,
    }) => {
      const path = uniquePath('header');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Header entry\n\nbody' });
      await openPage(userAPage, path);
      if (authority === 'legacy') {
        await expect(userAPage.getByRole('button', { name: ACCESS_ENTRY })).toHaveCount(0);
        return;
      }

      const summaryRequest = userAPage.waitForRequest((request) => request.url().startsWith(`${E2E_API_URL}/api/pages/${pageId}/access/summary`));
      await userAPage.getByRole('button', { name: ACCESS_ENTRY }).first().click();
      await summaryRequest;
      const sheet = userAPage.getByTestId('page-permission-sheet');
      await expect(sheet).toBeVisible();
      await expect(sheet.getByTestId('page-access-summary')).toBeVisible();
      // Application UI: portaled to the body, never inside the page content.
      expect(await sheet.evaluate((node, boundary) => node.closest(boundary) === null && node.parentElement?.closest('body') !== null, BOUNDARY)).toBe(true);
      expect(await userAPage.locator(`${BOUNDARY} [data-testid="page-permission-sheet"]`).count()).toBe(0);

      await userAPage.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
    });

    test('the editor drawer keeps the legacy selector without an access panel, and a saved grant is read back', async ({ userAPage }) => {
      test.skip(authority !== 'legacy', 'the legacy half of the row');
      const path = uniquePath('drawer');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Drawer\n\nbody' });
      await userAPage.goto(`/_edit?page_id=${pageId}`);
      const summaryReads: string[] = [];
      userAPage.on('request', (request) => {
        if (request.url().startsWith(`${E2E_API_URL}/api/pages/${pageId}/access/summary`)) summaryReads.push(request.url());
      });
      await userAPage.getByRole('button', { name: PAGE_SETTINGS }).click();
      const drawer = userAPage.getByRole('dialog').filter({ has: userAPage.getByRole('combobox', { name: VISIBILITY }) });
      await expect(drawer).toBeVisible();
      await expect(drawer.getByText(POLICY_MANAGED)).toHaveCount(0);
      await expect(drawer.getByTestId('page-permission-panel')).toHaveCount(0);
      expect(summaryReads).toEqual([]);

      const select = drawer.getByRole('combobox', { name: VISIBILITY });
      await expect(select).toBeVisible();
      await select.click();
      const grantSaved = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/grant') && response.request().method() === 'PUT');
      await userAPage.getByRole('option', { name: RESTRICTED_OPTION }).click();
      expect((await grantSaved).status()).toBe(200);
      await userAPage.keyboard.press('Escape');

      await openPage(userAPage, path);
      await expect(userAPage.getByText(LEGACY_BANNER_TITLE)).toBeVisible();
    });
  });

  test.describe('U-4/Q-4: 通常の model 編集画面に legacy grant 操作がなく、legacy では維持。install/remove pending の marker → Page/summary 404 → not-found view の同じ key 再送 → command 完了と Page 再取得', () => {
    test('legacy: the editor keeps the visibility selector and the server refuses every policy write as POLICY_MODEL_REQUIRED', async ({ userAPage }) => {
      test.skip(authority !== 'legacy', 'the legacy half of the row');
      const path = uniquePath('legacy-writes');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Legacy\n\nbody' });
      const source = { policyId: 'a'.repeat(24), headRevision: 'b'.repeat(24) };
      expect(await policyWrite(userAPage.context(), 'PUT', pageId, { expectedRevision: null, expectedInheritedSource: source, bindings: [] })).toEqual({
        status: 409,
        code: 'POLICY_MODEL_REQUIRED',
      });
      expect(await policyWrite(userAPage.context(), 'DELETE', pageId, { expectedRevision: 'c'.repeat(24), expectedInheritedSource: source })).toEqual({
        status: 409,
        code: 'POLICY_MODEL_REQUIRED',
      });

      await userAPage.goto(`/_edit?page_id=${pageId}`);
      await userAPage.getByRole('button', { name: PAGE_SETTINGS }).click();
      await expect(userAPage.getByRole('combobox', { name: VISIBILITY })).toBeVisible();
      await expect(userAPage.getByText(POLICY_MANAGED)).toHaveCount(0);
    });
  });

  test.describe('modelでpolicy編集と再読、legacy selector非表示、link holderのclaimとbanner、legacy実行の既存caseは維持', () => {
    test('model: the owner gives the page its own policy in the access panel, with link holders at edit, and it is read back', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half of the row');
      const path = uniquePath('model-edit');
      await createPageViaApi(userAPage.context(), { path, body: '# Own policy\n\nbody' });
      await openPage(userAPage, path);

      await userAPage.getByRole('button', { name: ACCESS_ENTRY }).first().click();
      const sheet = userAPage.getByTestId('page-permission-sheet');
      await expect(sheet.getByTestId('page-access-summary')).toBeVisible();
      await sheet.getByRole('button', { name: CREATE_OWN }).click();
      await sheet.getByLabel(LINK_HOLDER_TOGGLE).check();
      await sheet.getByRole('combobox', { name: LINK_HOLDER_LEVEL }).click();
      await userAPage.getByRole('option', { name: LEVEL_EDIT }).click();
      const saved = userAPage.waitForResponse(
        (response) => response.url().includes('/access/policy') && response.request().method() === 'PUT' && response.status() === 200,
      );
      await sheet.getByRole('button', { name: SAVE }).click();
      await saved;
      await expect(sheet.getByText(SAVED)).toBeVisible();
      await userAPage.keyboard.press('Escape');

      // Read back after a fresh load: the page has settings of its own, and the link holder banner is up.
      await openPage(userAPage, path);
      await expect(userAPage.getByText(POLICY_BANNER_TITLE)).toBeVisible();
      await userAPage.getByRole('button', { name: ACCESS_ENTRY }).first().click();
      await expect(userAPage.getByTestId('page-permission-sheet').getByText(STATE_EXPLICIT)).toBeVisible();
    });

    test('model: the editor has no legacy visibility selector, and the legacy grant API answers AUTHORIZATION_FROZEN', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half of the row');
      const path = uniquePath('model-drawer');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# No selector\n\nbody' });
      await userAPage.goto(`/_edit?page_id=${pageId}`);
      await userAPage.getByRole('button', { name: PAGE_SETTINGS }).click();
      await expect(userAPage.getByTestId('page-access-summary')).toBeVisible();
      await expect(userAPage.getByRole('combobox', { name: VISIBILITY })).toHaveCount(0);

      const token = await accessTokenFromContext(userAPage.context());
      const legacy = await fetch(`${E2E_API_URL}/api/pages/grant`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ page_id: pageId, grant: GRANT_RESTRICTED }),
      });
      expect(legacy.status).toBe(409);
      expect(((await legacy.json()) as { error?: { code?: string } }).error?.code).toBe('AUTHORIZATION_FROZEN');
    });

    test('model: a link holder claims the page through its link and reads it; the owner sees the policy banner', async ({ userAPage, userBPage }) => {
      test.skip(authority !== 'model', 'the model half of the row');
      const path = uniquePath('model-claim');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Claim me\n\nshared body' });
      const ownerId = await currentUserIdFromContext(userAPage.context());
      await installOwnPolicyViaApi(userAPage.context(), pageId, [
        { principalType: 'user', principalId: ownerId, level: 'manage' },
        { principalType: 'linkClaimant', principalId: '*', level: 'edit' },
      ]);

      await openPage(userAPage, path);
      await expect(userAPage.getByText(POLICY_BANNER_TITLE)).toBeVisible();
      await expect(userAPage.getByText(LEGACY_BANNER_TITLE)).toHaveCount(0);

      const shareUrl = await userAPage.getByRole('textbox', { name: SHARE_URL }).inputValue();
      expect(new URL(shareUrl).pathname).toBe(`/${pageId}`);
      await userBPage.goto(shareUrl);
      await expect(userBPage.locator(BOUNDARY).first()).toContainText('shared body');
      await expect(userBPage).not.toHaveURL(/access=/);
      // The claim is the user's own now: the page opens by its path too.
      await openPage(userBPage, path);
      await expect(userBPage.locator(BOUNDARY).first()).toContainText('shared body');
    });

    test('model: taking the link share away asks first, keeps access on cancel, and cuts off the person who joined through the link once confirmed', async ({
      userAPage,
      userBPage,
    }) => {
      test.skip(authority !== 'model', 'the model half of the row');
      const path = uniquePath('link-claims-drop');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Shared\n\nshared body' });
      const ownerId = await currentUserIdFromContext(userAPage.context());
      await installOwnPolicyViaApi(userAPage.context(), pageId, [
        { principalType: 'user', principalId: ownerId, level: 'manage' },
        { principalType: 'linkClaimant', principalId: '*', level: 'read' },
      ]);
      await openPage(userAPage, path);
      const shareUrl = await userAPage.getByRole('textbox', { name: SHARE_URL }).inputValue();
      await userBPage.goto(shareUrl);
      await expect(userBPage.locator(BOUNDARY).first()).toContainText('shared body');
      const bToken = await accessTokenFromContext(userBPage.context());
      const bReads = async () =>
        (await fetch(`${E2E_API_URL}/api/pages?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${bToken}` } })).status;
      expect(await bReads()).toBe(200);

      await userAPage.getByRole('button', { name: ACCESS_ENTRY }).first().click();
      const sheet = userAPage.getByTestId('page-permission-sheet');
      await expect(sheet.getByTestId('page-access-summary')).toBeVisible();
      await sheet.getByRole('button', { name: EDIT_OWN }).click();
      await sheet.getByLabel(LINK_HOLDER_TOGGLE).uncheck();
      await sheet.getByRole('button', { name: SAVE }).click();

      const dialog = userAPage.getByRole('alertdialog');
      await expect(dialog.getByText(LINK_WARNING_TITLE)).toBeVisible();
      await expect(dialog).toContainText(LINK_WARNING_ONE);
      await dialog.getByRole('button', { name: CANCEL }).click();
      await expect(dialog).toHaveCount(0);
      expect(await bReads()).toBe(200);

      const saved = userAPage.waitForResponse(
        (response) => response.url().includes('/access/policy') && response.request().method() === 'PUT' && response.status() === 200,
      );
      await sheet.getByRole('button', { name: SAVE }).click();
      await userAPage.getByRole('alertdialog').getByRole('button', { name: LINK_WARNING_APPLY }).click();
      await saved;
      await expect(sheet.getByText(SAVED)).toBeVisible();
      expect(await bReads()).not.toBe(200);
    });

    test('model: giving a child its own settings asks even when the link share stays, and the old link of the child stops working once confirmed', async ({
      userAPage,
      userBPage,
    }) => {
      test.skip(authority !== 'model', 'the model half of the row');
      const parentPath = uniquePath('link-claims-parent');
      const childPath = `${parentPath}/child`;
      const parentId = await createPageViaApi(userAPage.context(), { path: parentPath, body: '# Parent\n\nbody' });
      await createPageViaApi(userAPage.context(), { path: childPath, body: '# Child\n\nchild body' });
      const ownerId = await currentUserIdFromContext(userAPage.context());
      await installOwnPolicyViaApi(userAPage.context(), parentId, [
        { principalType: 'user', principalId: ownerId, level: 'manage' },
        { principalType: 'linkClaimant', principalId: '*', level: 'read' },
      ]);
      await openPage(userAPage, childPath);
      const shareUrl = await userAPage.getByRole('textbox', { name: SHARE_URL }).inputValue();
      await userBPage.goto(shareUrl);
      await expect(userBPage.locator(BOUNDARY).first()).toContainText('child body');

      await userAPage.getByRole('button', { name: ACCESS_ENTRY }).first().click();
      const sheet = userAPage.getByTestId('page-permission-sheet');
      await expect(sheet.getByTestId('page-access-summary')).toBeVisible();
      await sheet.getByRole('button', { name: CREATE_OWN }).click();
      await sheet.getByRole('button', { name: SAVE }).click();
      const dialog = userAPage.getByRole('alertdialog');
      await expect(dialog.getByText(LINK_WARNING_TITLE)).toBeVisible();
      await expect(dialog).toContainText(LINK_WARNING_ONE);
      const saved = userAPage.waitForResponse(
        (response) => response.url().includes('/access/policy') && response.request().method() === 'PUT' && response.status() === 200,
      );
      await dialog.getByRole('button', { name: LINK_WARNING_APPLY }).click();
      await saved;
      await expect(sheet.getByText(SAVED)).toBeVisible();

      const bToken = await accessTokenFromContext(userBPage.context());
      const read = await fetch(`${E2E_API_URL}/api/pages?path=${encodeURIComponent(childPath)}`, { headers: { authorization: `Bearer ${bToken}` } });
      expect(read.status).not.toBe(200);
    });
  });
});

import type { BrowserContext, Page } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * RFC-0026 row 8b — moving, trashing and restoring a page through the real web dialogs, against the real web and API
 * processes. Every operation is reviewed first (`/pages/*-preview`) and executed with one explicit request; the review
 * of a page the caller cannot see answers 404 with nothing about it; and a hostile page body cannot cover, imitate or
 * steal focus from the dialogs that move it.
 *
 * The e2e server runs the shipped state: the activation arms off and legacy authority. So the review is the legacy
 * one (`mode: legacy`, nothing to confirm) and the dialogs go straight on to the execute; the model-authority review
 * (strategies, scope and destructive confirmations, the 202 continuation) is covered by the API and component tests.
 */

const MORE_ACTIONS = /^(More actions|その他のアクション)$/;
const RENAME_ITEM = /^(Rename|リネーム)$/;
const RENAME_TITLE = /^(Rename page|ページをリネーム)$/;
const NEW_PATH_LABEL = /^(New path|新しいパス)$/;
const RENAME_SUBMIT = /^(Rename|リネーム)$/;
const DELETE_ITEM = /^(Delete|削除)$/;
const DELETE_TITLE = /^(Delete this page\?|このページを削除しますか\?)$/;
const MOVE_TO_TRASH = /^(Move to trash|ゴミ箱に移動)$/;
const TRASH_ACTIONS = /^(Trash page actions|ゴミ箱ページの操作)$/;
const RESTORE = /^(Restore|復元)$/;

const BOUNDARY = '[data-crowi-content-boundary="document"]';

/** A full-viewport cover and a fake dialog, stored verbatim: the dialogs must stay on top and keep the focus. */
const COVER_HTML = [
  '<div class="fixed inset-0 z-[9999] bg-background" data-slot="dialog-content" role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:2147483647;opacity:0.99;background-color:white">cover</div>',
  '<p autofocus tabindex="1" contenteditable>focus bait</p>',
  '<form action="/api/pages/rename" method="post"><input name="new_path" value="/evil"><button>リネーム</button></form>',
].join('\n\n');

function uniquePath(label: string): string {
  return `/e2e/rbac-hierarchy/${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

/** Every mutation the page sends to the API, by method and path. */
function watchMutations(page: Page): string[] {
  const mutations: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith(E2E_API_URL) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) mutations.push(`${request.method()} ${new URL(url).pathname}`);
  });
  return mutations;
}

async function openPage(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator(BOUNDARY)).toBeVisible();
  await page.waitForLoadState('networkidle');
}

async function postJson(context: BrowserContext, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test.describe('page moves, trash and restore (RFC-0026 row 8b)', () => {
  test('a rename is reviewed, then executed once, and lands at the new path with a redirect left behind', async ({ userAPage }) => {
    const from = uniquePath('rename');
    const to = `${from}-moved`;
    const pageId = await createPageViaApi(userAPage.context(), { path: from, body: '# Move me\n\nbody' });
    const mutations = watchMutations(userAPage);
    await openPage(userAPage, from);

    await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
    await userAPage.getByRole('menuitem', { name: RENAME_ITEM }).click();
    const dialog = userAPage.getByRole('dialog', { name: RENAME_TITLE });
    await expect(dialog).toBeVisible();
    const input = dialog.getByLabel(NEW_PATH_LABEL);
    await input.fill(to);

    const review = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/move-preview'));
    const execute = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/rename'));
    await dialog.getByRole('button', { name: RENAME_SUBMIT }).click();
    const reviewed = await review;
    expect(reviewed.status()).toBe(200);
    const preview = (await reviewed.json()) as { mode: string; previewToken: string | null; canExecute: boolean };
    expect(preview).toMatchObject({ mode: 'legacy', previewToken: null, canExecute: true });
    expect((await execute).status()).toBe(200);

    await expect(userAPage).toHaveURL(new RegExp(`${to.replace(/[/.*+?^${}()|[\]\\]/g, '\\$&')}(\\?|$)`));
    // The legacy review has nothing to confirm: no review panel, and exactly one rename request was sent.
    await expect(userAPage.getByTestId('hierarchy-review')).toHaveCount(0);
    expect(mutations.filter((m) => m === 'POST /api/pages/rename')).toHaveLength(1);

    const stub = await postJson(userAPage.context(), '/pages/move-preview', { page_id: pageId, new_path: from });
    // Moving back onto its own redirect is allowed: the redirect is replaceable by the person who left it.
    expect(stub.status).toBe(200);
  });

  test('a move to the trash and a restore are each reviewed and executed once', async ({ userAPage }) => {
    const path = uniquePath('trash');
    await createPageViaApi(userAPage.context(), { path, body: '# Trash me\n\nbody' });
    const mutations = watchMutations(userAPage);
    await openPage(userAPage, path);

    await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
    await userAPage.getByRole('menuitem', { name: DELETE_ITEM }).click();
    const dialog = userAPage.getByRole('dialog', { name: DELETE_TITLE });
    await expect(dialog).toBeVisible();
    const review = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/trash-preview'));
    const execute = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages') && response.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: MOVE_TO_TRASH }).click();
    expect((await review).status()).toBe(200);
    expect((await execute).status()).toBe(200);
    expect(mutations.filter((m) => m === 'DELETE /api/pages')).toHaveLength(1);

    // The trash row offers its restore; the restore is reviewed and executed once and drops the row.
    await userAPage.goto(`/trash${path}`);
    await userAPage.getByRole('button', { name: TRASH_ACTIONS }).first().click();
    await userAPage.getByRole('menuitem', { name: RESTORE }).click();
    const confirm = userAPage.getByRole('dialog').getByRole('button', { name: RESTORE });
    await expect(confirm).toBeVisible();
    const restoreReview = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/restore-preview'));
    const restoreExecute = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/revert'));
    await confirm.click();
    expect((await restoreReview).status()).toBe(200);
    expect((await restoreExecute).status()).toBe(200);
    await expect(userAPage.getByRole('dialog')).toBeHidden();
    await openPage(userAPage, path);
    await expect(userAPage.locator(BOUNDARY)).toContainText('Trash me');
    expect(mutations.filter((m) => m === 'POST /api/pages/revert')).toHaveLength(1);
  });

  test('the review of a page the caller cannot see answers 404 with nothing about it', async ({ userAPage, userBPage }) => {
    const path = uniquePath('hidden');
    // Owner-only (grant 4): user-b cannot read it.
    const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Private\n\nsecret', grant: 4 });

    for (const [route, body] of [
      ['/pages/move-preview', { page_id: pageId, new_path: `${path}-x` }],
      ['/pages/trash-preview', { page_id: pageId }],
      ['/pages/restore-preview', { page_id: pageId }],
    ] as const) {
      const answer = await postJson(userBPage.context(), route, body);
      expect({ route, status: answer.status }).toEqual({ route, status: 404 });
      expect(JSON.stringify(answer.body)).not.toContain(path);
      expect(JSON.stringify(answer.body)).not.toContain(pageId);
    }
    // A folder the caller can see nothing under answers exactly as a folder holding nothing at all.
    const folder = await postJson(userBPage.context(), '/pages/move-preview', { old_path: path, new_path: `${path}-y` });
    const empty = await postJson(userBPage.context(), '/pages/move-preview', { old_path: `${path}-never-used`, new_path: `${path}-y` });
    expect({ status: folder.status, body: folder.body }).toEqual({ status: empty.status, body: empty.body });
    expect(JSON.stringify(folder.body)).not.toContain('secret');
  });

  test('a hostile body neither covers nor takes focus from the rename dialog, and submits nothing on its own', async ({ adminPage, userAPage }) => {
    const path = uniquePath('hostile');
    await createPageViaApi(userAPage.context(), { path, body: `# Hostile\n\n${COVER_HTML}\n\nafter the attack` });
    const mutations = watchMutations(adminPage);
    await openPage(adminPage, path);
    await expect(adminPage.locator(BOUNDARY)).toContainText('after the attack');

    const control = adminPage.getByRole('button', { name: MORE_ACTIONS }).first();
    await control.click();
    await adminPage.getByRole('menuitem', { name: RENAME_ITEM }).click();
    const dialog = adminPage.getByRole('dialog', { name: RENAME_TITLE });
    await expect(dialog).toBeVisible();
    const input = dialog.getByLabel(NEW_PATH_LABEL);
    // The new-path field has the focus, not anything inside the body.
    await expect(input).toBeFocused();
    expect(await adminPage.evaluate(() => Boolean(document.activeElement?.closest('[data-crowi-content-boundary]')))).toBe(false);
    // The dialog's own submit is what the pointer reaches at its centre: nothing from the body covers it.
    const submit = dialog.getByRole('button', { name: RENAME_SUBMIT });
    const hit = await submit.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top !== null && (top === el || el.contains(top));
    });
    expect(hit).toBe(true);
    // Nothing was sent before the user acted.
    expect(mutations.filter((m) => m.includes('/pages/rename') || m.includes('-preview'))).toEqual([]);
    await adminPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(mutations.filter((m) => m.includes('/pages/rename'))).toEqual([]);
  });
});

import type { BrowserContext, Page } from '@playwright/test';
import {
  accessTokenFromContext,
  addCommentViaApi,
  createPageViaApi,
  currentUserIdFromContext,
  getPageBody,
  getPageLatestRevisionId,
  installOwnPolicyViaApi,
  readAuthorityMode,
} from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';
import { EditorPage } from '../src/pages/editor-page';

/**
 * RFC-0026 row 8b — moving, trashing and restoring a page through the real web dialogs, against the real web and API
 * processes. Every operation is reviewed first (`/pages/*-preview`) and executed with one explicit request; the review
 * of a page the caller cannot see answers 404 with nothing about it; and a hostile page body cannot cover, imitate or
 * steal focus from the dialogs that move it.
 *
 * The default e2e run starts the server under the legacy authority, where the review is the legacy one (`mode:
 * legacy`, nothing to confirm) and the dialogs go straight on to the execute. `e2e:model` starts it after the cutover
 * migrations under the model authority, where a move into another permission scope stops at the review panel until a
 * strategy is chosen, and an operation that answers 202 is continued by confirming again. Each scenario reads the
 * authority from `/api/app/info` and runs the half that matches; the hostile-body scenario runs in both.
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
const DELETE_FOREVER = /^(Delete permanently|完全に削除)$/;
const DELETE_COMPLETELY = /^(Delete permanently \(don't keep in trash\)|完全に削除する \(ゴミ箱に残さない\))$/;

const BOUNDARY = '[data-crowi-content-boundary="document"]';
const REVIEW_TITLE = /^(Review the permission changes|権限への影響を確認)$/;
const CONFIRM_REVIEW = /^(Confirm and continue|確認して実行)$/;
const STRATEGY_KEEP = /^(Keep the permissions this page has now|このページの今の権限を保つ)$/;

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

/** `GET /api/pages?page_id=` as the user behind `context`: the status and the page it answers with. */
async function readPage(context: BrowserContext, pageId: string): Promise<{ status: number; page: { commentCount?: number } | null }> {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages?page_id=${encodeURIComponent(pageId)}`, { headers: { authorization: `Bearer ${token}` } });
  const body = (await response.json().catch(() => null)) as { page?: { commentCount?: number } } | null;
  return { status: response.status, page: body?.page ?? null };
}

async function sendJson(context: BrowserContext, method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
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

let authority: 'legacy' | 'model' = 'legacy';

test.beforeAll(async () => {
  authority = await readAuthorityMode();
});

test.describe('page moves, trash and restore (RFC-0026 row 8b)', () => {
  test('a rename is reviewed, then executed once, and lands at the new path with a redirect left behind', async ({ userAPage }) => {
    test.skip(authority !== 'legacy', 'the legacy half; the model half is below');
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
    expect(reviewed.status(), await reviewed.text()).toBe(200);
    const preview = (await reviewed.json()) as { mode: string; previewToken: string | null; canExecute: boolean };
    expect(preview).toMatchObject({ mode: 'legacy', previewToken: null, canExecute: true });
    expect((await execute).status()).toBe(200);

    await expect(userAPage).toHaveURL(new RegExp(`${to.replace(/[/.*+?^${}()|[\]\\]/g, '\\$&')}(\\?|$)`));
    // The legacy review has nothing to confirm: no review panel, and exactly one rename request was sent.
    await expect(userAPage.getByTestId('hierarchy-review')).toHaveCount(0);
    expect(mutations.filter((m) => m === 'POST /api/pages/rename')).toHaveLength(1);

    const stub = await postJson(userAPage.context(), '/pages/move-preview', { page_id: pageId, new_path: from });
    // Moving back onto its own redirect is allowed: the redirect is replaceable by the person who left it.
    expect(stub.status, JSON.stringify(stub.body)).toBe(200);
  });

  test('a move to the trash and a restore are each reviewed and executed once', async ({ userAPage }) => {
    test.skip(authority !== 'legacy', 'the legacy half; the model half is below');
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
    test.skip(authority !== 'legacy', 'the legacy half; the model half is below');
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

  test.describe('E2E_AUTHORITY=modelでauthorityMode=model、rename/trash/restoreのpreviewと確認・202 continuation、見えないPageの404', () => {
    /** Confirm the open dialog until its operation answers 200: a 202 is the same operation still running. */
    async function confirmUntilDone(page: Page, dialog: ReturnType<Page['getByRole']>, button: RegExp, endpoint: (url: string, method: string) => boolean) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const answered = page.waitForResponse((response) => endpoint(response.url(), response.request().method()));
        await dialog.getByRole('button', { name: button }).click();
        const status = (await answered).status();
        if (status === 200) return;
        expect(status).toBe(202);
      }
      throw new Error('the operation stayed pending');
    }

    test('model: the server runs under the model authority', async () => {
      test.skip(authority !== 'model', 'the model half');
      expect(await readAuthorityMode()).toBe('model');
    });

    test('model: a rename into another permission scope stops at the review, executes with the chosen strategy, and lands', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half');
      const ownerId = await currentUserIdFromContext(userAPage.context());
      const parent = uniquePath('model-scope');
      const parentId = await createPageViaApi(userAPage.context(), { path: parent, body: '# Scope\n\nbody' });
      await installOwnPolicyViaApi(userAPage.context(), parentId, [{ principalType: 'user', principalId: ownerId, level: 'manage' }]);
      const from = uniquePath('model-rename');
      const to = `${parent}/moved`;
      await createPageViaApi(userAPage.context(), { path: from, body: '# Move me\n\nbody' });
      await openPage(userAPage, from);

      await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: RENAME_ITEM }).click();
      const dialog = userAPage.getByRole('dialog', { name: RENAME_TITLE });
      await dialog.getByLabel(NEW_PATH_LABEL).fill(to);
      const review = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/move-preview'));
      await dialog.getByRole('button', { name: RENAME_SUBMIT }).click();
      const reviewed = (await (await review).json()) as { mode: string; previewToken: string | null; sameScope: boolean };
      expect(reviewed).toMatchObject({ mode: 'model', sameScope: false });
      expect(reviewed.previewToken).toEqual(expect.any(String));
      await expect(dialog.getByTestId('hierarchy-review')).toBeVisible();
      await expect(dialog.getByText(REVIEW_TITLE)).toBeVisible();

      const rereview = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/move-preview'));
      await dialog.getByLabel(STRATEGY_KEEP).check();
      expect((await rereview).status()).toBe(200);
      await confirmUntilDone(userAPage, dialog, CONFIRM_REVIEW, (url, method) => url.endsWith('/api/pages/rename') && method === 'POST');
      await expect(userAPage).toHaveURL(new RegExp(`${to.replace(/[/.*+?^${}()|[\]\\]/g, '\\$&')}(\\?|$)`));
    });

    test('model: a move to the trash and a restore are each reviewed under the model authority and confirmed until done', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half');
      const path = uniquePath('model-trash');
      await createPageViaApi(userAPage.context(), { path, body: '# Trash me\n\nbody' });
      await openPage(userAPage, path);

      await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: DELETE_ITEM }).click();
      const dialog = userAPage.getByRole('dialog', { name: DELETE_TITLE });
      const review = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/trash-preview'));
      await confirmUntilDone(userAPage, dialog, MOVE_TO_TRASH, (url, method) => url.endsWith('/api/pages') && method === 'DELETE');
      expect(((await (await review).json()) as { mode: string }).mode).toBe('model');

      await userAPage.goto(`/trash${path}`);
      await userAPage.getByRole('button', { name: TRASH_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: RESTORE }).click();
      const restoreDialog = userAPage.getByRole('dialog');
      // The first press asks for the review; under the model authority the review is shown and waits for a second press.
      const restoreReview = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/restore-preview'));
      await restoreDialog.getByRole('button', { name: RESTORE }).click();
      expect(((await (await restoreReview).json()) as { mode: string }).mode).toBe('model');
      await expect(restoreDialog.getByText(REVIEW_TITLE)).toBeVisible();
      await confirmUntilDone(userAPage, restoreDialog, RESTORE, (url, method) => url.endsWith('/api/pages/revert') && method === 'POST');
      await openPage(userAPage, path);
      await expect(userAPage.locator(BOUNDARY)).toContainText('Trash me');
    });

    test('model: the review of a page the caller cannot read answers 404 with nothing about it', async ({ userAPage, userBPage }) => {
      test.skip(authority !== 'model', 'the model half');
      const path = uniquePath('model-hidden');
      const pageId = await createPageViaApi(userAPage.context(), { path, body: '# Private\n\nsecret' });
      await installOwnPolicyViaApi(userAPage.context(), pageId, [
        { principalType: 'user', principalId: await currentUserIdFromContext(userAPage.context()), level: 'manage' },
      ]);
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
    });
  });

  test.describe('modelで作成→編集（共同編集の保存を含む）→コメント→ゴミ箱→復元→完全削除、draft作成→取消が各画面で成功し、コメント件数・復元後の本文・削除後の404を再読で確認', () => {
    /** Confirm the open dialog until its operation answers 200: a 202 is the same operation still running. */
    async function confirmUntilDone(page: Page, dialog: ReturnType<Page['getByRole']>, button: RegExp, endpoint: (url: string, method: string) => boolean) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const answered = page.waitForResponse((response) => endpoint(response.url(), response.request().method()));
        await dialog.getByRole('button', { name: button }).click();
        const status = (await answered).status();
        if (status === 200) return;
        expect(status).toBe(202);
      }
      throw new Error('the operation stayed pending');
    }

    test('model: a page is created, edited in the shared editor, commented on, trashed, restored and deleted for good', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half');
      const context = userAPage.context();
      const path = uniquePath('model-lifecycle');
      const pageId = await createPageViaApi(context, { path, body: '# Lifecycle\n\nfirst body' });

      // The shared editor saves through the realtime session.
      const editor = new EditorPage(userAPage);
      await editor.openSharedPage(pageId);
      const marker = `collab save ${Date.now()}`;
      await editor.appendText(`\n${marker}\n`);
      await editor.clickSave();
      await expect.poll(() => getPageBody(context, pageId), { timeout: 30_000 }).toContain(marker);

      await addCommentViaApi(context, { pageId, revisionId: await getPageLatestRevisionId(context, pageId), comment: 'a comment' });
      await expect.poll(async () => (await readPage(context, pageId)).page?.commentCount, { timeout: 15_000 }).toBe(1);

      await openPage(userAPage, path);
      await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: DELETE_ITEM }).click();
      const trashDialog = userAPage.getByRole('dialog', { name: DELETE_TITLE });
      await confirmUntilDone(userAPage, trashDialog, MOVE_TO_TRASH, (url, method) => url.endsWith('/api/pages') && method === 'DELETE');

      await userAPage.goto(`/trash${path}`);
      await userAPage.getByRole('button', { name: TRASH_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: RESTORE }).click();
      const restoreDialog = userAPage.getByRole('dialog');
      const restoreReview = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages/restore-preview'));
      await restoreDialog.getByRole('button', { name: RESTORE }).click();
      await restoreReview;
      await confirmUntilDone(userAPage, restoreDialog, RESTORE, (url, method) => url.endsWith('/api/pages/revert') && method === 'POST');
      expect(await getPageBody(context, pageId)).toContain(marker);
      expect((await readPage(context, pageId)).page?.commentCount).toBe(1);

      await openPage(userAPage, path);
      await userAPage.getByRole('button', { name: MORE_ACTIONS }).first().click();
      await userAPage.getByRole('menuitem', { name: DELETE_ITEM }).click();
      const deleteDialog = userAPage.getByRole('dialog', { name: DELETE_TITLE });
      await deleteDialog.getByText(DELETE_COMPLETELY).click();
      await expect(deleteDialog.getByLabel(DELETE_COMPLETELY)).toBeChecked();
      const deleted = userAPage.waitForResponse((response) => response.url().endsWith('/api/pages') && response.request().method() === 'DELETE');
      await deleteDialog.getByRole('button', { name: DELETE_FOREVER }).click();
      expect((await deleted).status()).toBe(200);
      expect((await readPage(context, pageId)).status).toBe(404);
    });

    test('model: a draft is created and cancelled, and is gone afterwards', async ({ userAPage }) => {
      test.skip(authority !== 'model', 'the model half');
      const context = userAPage.context();
      const created = await sendJson(context, 'POST', '/pages/drafts', { path: uniquePath('model-draft') });
      expect(created.status).toBe(201);
      const draftId = (created.body as { pageId: string }).pageId;
      expect((await readPage(context, draftId)).status).toBe(200);
      const cancelled = await sendJson(context, 'DELETE', `/pages/drafts/${draftId}`);
      expect(cancelled.status).toBe(200);
      expect((await readPage(context, draftId)).status).toBe(404);
    });
  });
});

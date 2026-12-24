import { accessTokenFromContext, createPageViaApi, currentUserIdFromContext, deletePageViaApi, getPageBody, getPageLatestRevisionId } from '../src/api';
import { E2E_API_URL, e2eUsers } from '../src/config';
import { expectUserMenuIdentity, loginViaUI, logoutViaUI, overwriteTokensViaApi } from '../src/auth';
import { expect, test } from '../src/fixtures';
import { EditorPage } from '../src/pages/editor-page';

test.describe('auth state propagation', () => {
  test('opening /login?continue= while signed in moves on without leaving a history entry', async ({ userAPage }) => {
    const userPage = new RegExp(`/user/${e2eUsers.userA.username}$`);
    await userAPage.goto(`/user/${e2eUsers.userA.username}`);
    await expectUserMenuIdentity(userAPage, e2eUsers.userA);

    await userAPage.goto('/login?continue=/trash');
    await expect(userAPage).toHaveURL(/\/trash$/, { timeout: 30_000 });

    await userAPage.goBack();
    await expect(userAPage).toHaveURL(userPage);
  });

  test('opening /login while signed in moves to the own user page', async ({ userAPage }) => {
    await userAPage.goto('/login');
    await expect(userAPage).toHaveURL(new RegExp(`/user/${e2eUsers.userA.username}$`), { timeout: 30_000 });
  });

  test('cross-tab logout redirects the existing tab to login', async ({ browser }) => {
    const context = await browser.newContext();
    const tabA = await context.newPage();
    await loginViaUI(tabA, e2eUsers.userA);
    await tabA.goto(`/user/${e2eUsers.userA.username}`);

    const tabB = await context.newPage();
    await tabB.goto(`/user/${e2eUsers.userA.username}`);
    await expectUserMenuIdentity(tabB, e2eUsers.userA);

    await logoutViaUI(tabB, e2eUsers.userA);
    await expect(tabA).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 30_000 });
    await context.close();
  });

  test('cross-tab account switch updates the existing tab header identity', async ({ browser }) => {
    const context = await browser.newContext();
    const tabA = await context.newPage();
    await loginViaUI(tabA, e2eUsers.userA);
    await tabA.goto(`/user/${e2eUsers.userA.username}`);

    const tabB = await context.newPage();
    await tabB.goto(`/user/${e2eUsers.userA.username}`);
    await expectUserMenuIdentity(tabB, e2eUsers.userA);

    await overwriteTokensViaApi(tabB, e2eUsers.userB);
    await expectUserMenuIdentity(tabA, e2eUsers.userB);
    await context.close();
  });

  test('authenticated reload does not bounce to login', async ({ userAPage }) => {
    await userAPage.goto(`/user/${e2eUsers.userA.username}`);
    await expectUserMenuIdentity(userAPage, e2eUsers.userA);

    await userAPage.reload();
    await expect(userAPage).not.toHaveURL(/\/login(?:\?.*)?$/);
    await expectUserMenuIdentity(userAPage, e2eUsers.userA);
  });

  test('explicit logout clears state before logging in as another user', async ({ page }) => {
    await loginViaUI(page, e2eUsers.userA);
    await logoutViaUI(page, e2eUsers.userA);
    await loginViaUI(page, e2eUsers.userB);

    await expectUserMenuIdentity(page, e2eUsers.userB);
  });

  test('transient server error keeps the session instead of bouncing to login', async ({ userAPage }) => {
    await userAPage.goto(`/user/${e2eUsers.userA.username}`);
    await expectUserMenuIdentity(userAPage, e2eUsers.userA);

    // Emulate the API server being temporarily down for the auth check. This is
    // network-layer fault injection (Playwright route interception) — the app
    // is unmodified; only the `/auth/me` response is replaced with a 503.
    await userAPage.route('**/api/auth/me', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'emulated outage' } }),
      });
    });

    await userAPage.reload();

    // A 5xx must NOT log an authenticated user out: the app surfaces the
    // server-error modal and stays put rather than redirecting to /login
    // (the `fetchMe` 5xx branch keeps the tokens).
    await expect(userAPage.getByRole('dialog')).toContainText('Server error');
    await expect(userAPage).not.toHaveURL(/\/login(?:\?.*)?$/);

    // Recovery: once the server is healthy again, the connection context's
    // automatic retry (5s countdown — `RETRY_INTERVALS[0]` in
    // connection-context.tsx) re-fetches `/auth/me` and restores the
    // authenticated identity WITHOUT a re-login — proving the session was
    // never cleared during the outage. Do not drive this via the "reconnect
    // now" button: a manual click races the same auto-retry timer (both
    // call the same registered retry callback), and can catch the button
    // mid-unmount just as the auto-retry closes the error dialog, detaching
    // the element under Playwright's click. The manual-retry wiring itself
    // is covered by a unit test instead (auth-sync.test.tsx: "refetches the
    // auth query via the single registered retry callback").
    await userAPage.unroute('**/api/auth/me');
    await expect(userAPage.getByRole('dialog')).not.toBeVisible({ timeout: 15_000 });
    await expectUserMenuIdentity(userAPage, e2eUsers.userA);
  });

  test('the editor only resumes with the account that opened it, and saves as that account', async ({ browser }) => {
    const context = await browser.newContext();
    const editorTab = await context.newPage();
    await loginViaUI(editorTab, e2eUsers.userA);
    const userAId = await currentUserIdFromContext(context);
    const pageId = await createPageViaApi(context, { path: `/e2e/editor-reauth-${Date.now()}`, body: '# editor reauth\n' });
    const marker = `reauth-marker-${Date.now()}`;

    try {
      const editor = new EditorPage(editorTab);
      await editor.openSharedPage(pageId);
      await editor.appendText(` ${marker}`);
      const revisionBefore = await getPageLatestRevisionId(context, pageId);

      const otherTab = await context.newPage();
      await otherTab.goto(`/user/${e2eUsers.userA.username}`);
      await logoutViaUI(otherTab, e2eUsers.userA);
      await loginViaUI(otherTab, e2eUsers.userB);

      const dialog = editorTab.getByRole('dialog');
      await expect(dialog).toContainText(/You are signed in with a different account|別のアカウントでログインされています/);
      await expect(editorTab.locator('.cm-content').first()).toContainText(marker);

      await dialog.locator('input[type="email"]').fill(e2eUsers.userA.email);
      await dialog.locator('input[type="password"]').fill(e2eUsers.userA.password);
      await dialog.locator('form button[type="submit"]').click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });

      // The collab session is rebuilt with the new token; a click before it is back does nothing, so retry until saved.
      await expect(async () => {
        await editor.waitUntilEditable();
        await editor.clickSave();
        await expect(editorTab).not.toHaveURL(/\/_edit/, { timeout: 5_000 });
      }).toPass({ timeout: 45_000 });

      const revisionAfter = await getPageLatestRevisionId(context, pageId);
      expect(revisionAfter).not.toBe(revisionBefore);
      expect(await getPageBody(context, pageId)).toContain(marker);

      const response = await fetch(`${E2E_API_URL}/api/pages/${pageId}/revisions`, {
        headers: { authorization: `Bearer ${await accessTokenFromContext(context)}` },
      });
      const { revisions } = (await response.json()) as { revisions: { _id: string; author?: { _id: string }; savedBy?: { _id: string } }[] };
      const saved = revisions.find((revision) => revision._id === revisionAfter);
      expect(saved?.author?._id).toBe(userAId);
      expect(saved?.savedBy?._id).toBe(userAId);
    } finally {
      // The stored token is the editor account's again only if the sign-in above went through.
      await overwriteTokensViaApi(editorTab, e2eUsers.userA);
      await deletePageViaApi(context, { pageId });
      await context.close();
    }
  });
});

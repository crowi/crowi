import type { BrowserContext } from '@playwright/test';
import { accessTokenFromContext } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';

/** The saved language of the signed-in user, which `LocaleSync` writes back to the cookie on every full load. */
async function requestMe(context: BrowserContext, init?: { method: 'PUT'; body: unknown }) {
  const response = await fetch(`${E2E_API_URL}/api/me`, {
    method: init?.method ?? 'GET',
    headers: { authorization: `Bearer ${await accessTokenFromContext(context)}`, 'content-type': 'application/json' },
    body: init ? JSON.stringify(init.body) : undefined,
  });
  expect(response.ok, await response.clone().text()).toBe(true);
  return (await response.json()) as { name: string; email: string; lang: string };
}

// Both directions: Japanese is also what an uninitialised request falls back to.
for (const [viewer, other, mailHeading, guidelinesHeading] of [
  ['ja', 'en', 'メール設定', 'ページ整理方針'],
  ['en', 'ja', 'Mail settings', 'Page organization guidelines'],
] as const) {
  test(`a server-rendered heading stays in ${viewer} for a ${viewer} viewer while someone else uses ${other}`, async ({ adminPage, userAPage }) => {
    const admin = await requestMe(adminPage.context());
    const user = await requestMe(userAPage.context());
    const save = (page: typeof adminPage, { name, email }: typeof admin, lang: string) =>
      requestMe(page.context(), { method: 'PUT', body: { userForm: { name, email, lang } } });
    try {
      await save(adminPage, admin, viewer);
      await save(userAPage, user, other);
      await adminPage.goto('/admin');
      await expect(adminPage.locator('html')).toHaveAttribute('lang', viewer);
      await adminPage.waitForLoadState('networkidle');
      // Someone else's full page load renders in their language between the two steps.
      await userAPage.goto('/');
      await expect(userAPage.locator('html')).toHaveAttribute('lang', other);

      // A client-side navigation: the root layout is not rendered again, only the page is.
      for (const [path, heading] of [
        ['/admin/mail', mailHeading],
        ['/admin/wiki-guidelines', guidelinesHeading],
      ] as const) {
        await adminPage.locator(`a[href="${path}"]`).first().click();
        // The dev server compiles a page on its first visit, and the URL changes only after that.
        await expect(adminPage).toHaveURL(new RegExp(`${path}$`), { timeout: 30_000 });
        await expect(adminPage.getByRole('heading', { level: 1 })).toHaveText(heading);
      }
    } finally {
      await save(adminPage, admin, admin.lang);
      await save(userAPage, user, user.lang);
    }
  });
}

for (const [locale, title] of [
  ['ja-JP', 'サインイン | Crowi'],
  ['en-US', 'Sign in | Crowi'],
] as const) {
  test(`the sign-in page is titled for a ${locale} browser`, async ({ browser }) => {
    const context = await browser.newContext({ locale });
    try {
      const page = await context.newPage();
      await page.goto('/login');
      await expect(page).toHaveTitle(title);
    } finally {
      await context.close();
    }
  });
}

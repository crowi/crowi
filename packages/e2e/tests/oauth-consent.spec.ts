import type { Page } from '@playwright/test';
import { E2E_WEB_URL, e2eUsers } from '../src/config';
import { expect, test } from '../src/fixtures';

const CALLBACK = 'http://127.0.0.1:51234/callback';

const authorizeUrl = (state: string) =>
  `/oauth/authorize?${new URLSearchParams({
    client_id: 'crowi-cli',
    redirect_uri: CALLBACK,
    scope: 'pages:read',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    state,
  })}`;

/** Click a consent button and return the query the loopback callback received. */
async function answerConsent(page: Page, button: RegExp): Promise<Record<string, string>> {
  const callback = page.waitForURL((url) => url.href.startsWith(CALLBACK));
  await page.getByRole('button', { name: button }).click();
  await callback;
  return Object.fromEntries(new URL(page.url()).searchParams);
}

test.describe('OAuth consent through the authorization context', () => {
  test('crowi-cli authorizes through login and consent and receives code, state and iss', async ({ page }) => {
    // Nothing listens on the CLI's loopback port in this test.
    await page.route(
      (url) => url.href.startsWith(CALLBACK),
      (route) => route.fulfill({ status: 200, body: 'ok' }),
    );

    const response = await page.goto(authorizeUrl('first'));
    expect(response?.headers()['x-frame-options']).toBe('DENY');
    await expect(page).toHaveURL(/\/login\?continue=/);
    await page.locator('#email').fill(e2eUsers.userA.email);
    await page.locator('#password').fill(e2eUsers.userA.password);
    await page.locator('form button[type="submit"]').click();

    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    const approved = await answerConsent(page, /^(Authorize|許可する)$/);
    expect(approved).toEqual({ code: expect.any(String), state: 'first', iss: E2E_WEB_URL });

    await page.goto(authorizeUrl('second'));
    const denied = await answerConsent(page, /^(Cancel|キャンセル)$/);
    expect(denied).toEqual({ error: 'access_denied', state: 'second', iss: E2E_WEB_URL });
  });
});

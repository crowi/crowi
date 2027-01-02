import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';
import { fulfillJson } from '../src/stub';

/** The backup codes are printed from a dialog over the profile: only the heading and the codes may reach the paper. */
test('printing the backup codes leaves the page behind them out', async ({ userAPage: page }) => {
  const codes = Array.from({ length: 10 }, (_, i) => Array(8).fill(`AB${i}C`).join('-'));
  const status = {
    enabled: true,
    enabledAt: '2026-01-02T00:00:00.000Z',
    backupCodesRemaining: 10,
    backupCodesConfirmed: true,
    hasPassword: true,
    encryptionAvailable: true,
  };
  await page.route(`${E2E_API_URL}/api/me/two-factor`, (route) => (route.request().method() === 'GET' ? fulfillJson(route, status) : route.fallback()));
  await page.route(`${E2E_API_URL}/api/me/two-factor/backup-codes/regenerate`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    // The answer replaces the stored tokens, so hand back the ones in use.
    const tokens = await page.evaluate(() => ({ accessToken: localStorage.getItem('accessToken'), refreshToken: localStorage.getItem('refreshToken') }));
    return fulfillJson(route, { backupCodes: codes, backupCodesGeneratedAt: '2026-01-02T00:00:00.000Z', ...tokens, expiresIn: 3600 });
  });

  await page.goto('/me');
  const profileHeading = page.locator('main h1');
  await page.getByRole('tab', { name: 'Security & integrations' }).click();
  await expect(profileHeading).toBeVisible();
  await page.getByRole('button', { name: 'Make new backup codes' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="password"]').fill('secret-password');
  await dialog.locator('input[autocomplete="one-time-code"]').fill('123456');
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog.getByText(codes[0])).toBeVisible();

  await page.emulateMedia({ media: 'print' });
  await expect(profileHeading).toBeHidden();
  await expect(dialog.getByRole('button')).toHaveCount(0);
  await expect(dialog.getByRole('heading')).toBeVisible();
  for (const code of codes) await expect(dialog.getByText(code)).toBeInViewport({ ratio: 1 });
});

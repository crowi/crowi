import type { Locator } from '@playwright/test';
import { expect, test } from '../src/fixtures';

for (const [path, content] of [
  ['/admin/plugins', 'main ul.divide-y li'],
  ['/admin/plugins/edit?name=%40crowi%2Fplugin-search-mongo', 'main [data-slot="card-title"]'],
  ['/admin/users', 'main table tbody tr'],
] as const) {
  test(`${path} fits the width of a phone`, async ({ adminPage }) => {
    await adminPage.setViewportSize({ width: 320, height: 800 });
    await adminPage.goto(path);
    await expect(adminPage.locator(content).first()).toBeVisible();
    expect(await adminPage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
}

test('the account ID stays clear of the date next to it on a phone', async ({ userAPage }) => {
  await userAPage.setViewportSize({ width: 320, height: 800 });
  await userAPage.goto('/me');
  const id = userAPage.locator('p.font-mono').filter({ hasText: /^[0-9a-f]{24}$/ });
  await expect(id).toBeVisible();
  expect(await id.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test('the theme and language controls stay clear of the logo on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/login');
  await expect(page.locator('form')).toBeVisible();
  const logo = await page.getByRole('img', { name: 'Crowi' }).boundingBox();
  if (!logo) throw new Error('the logo is not laid out');
  const controls = page.getByRole('group').filter({ has: page.getByRole('button') });
  await expect(controls).toHaveCount(2);
  for (const bottom of await controls.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().bottom))) {
    expect(logo.y).toBeGreaterThanOrEqual(bottom);
  }
});

test('the new page dialog keeps its buttons within reach on a phone on its side', async ({ userAPage: page }) => {
  await page.goto('/');
  await page
    .getByRole('button', { name: /^(Create page|ページ作成)$/ })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const reachable = (button: Locator) =>
    button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });

  // With the list of shortcuts the dialog is taller than the screen. The wheel, unlike a scroll from script, moves only
  // a box the user can scroll.
  await page.setViewportSize({ width: 568, height: 320 });
  const cancel = dialog.getByRole('button', { name: /^(Cancel|キャンセル)$/ });
  await expect(dialog.locator('li').first()).toBeAttached();
  expect(await reachable(cancel)).toBe(false);
  await dialog.hover({ position: { x: 20, y: 20 } });
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => reachable(cancel)).toBe(true);

  await dialog.getByRole('textbox').fill('/low-viewport-page');
  const submit = dialog.locator('button[type="submit"]');
  await expect(submit).toBeEnabled();
  await expect.poll(() => reachable(submit)).toBe(true);
});

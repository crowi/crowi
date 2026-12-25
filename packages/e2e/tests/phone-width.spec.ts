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

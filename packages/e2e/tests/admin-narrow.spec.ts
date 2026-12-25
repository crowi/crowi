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

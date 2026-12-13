import type { Page } from '@playwright/test';
import { createPageViaApi, readAuthorityMode } from '../src/api';
import { expect, test } from '../src/fixtures';

/**
 * The desktop presence banner in a real browser: its size, and the page not
 * moving when another viewer arrives or leaves. jsdom has no layout engine,
 * so the unit suite can only pin class names.
 *
 * The pre-title row differs by authority: legacy draws an operable visibility
 * chip for the creator, the model authority draws none. Each case runs in the
 * matching run (`e2e` / `e2e:model`).
 */

/** New viewers are admitted after the 3s anti-flicker delay. */
const PRESENCE_TIMEOUT_MS = 25_000;

let authority: 'legacy' | 'model' = 'legacy';

test.beforeAll(async () => {
  authority = await readAuthorityMode();
});

function uniquePath(label: string): string {
  return `/e2e/desktop-presence/${label}-${Date.now()}`;
}

const row = (page: Page) => page.getByTestId('presence-toc-row-desktop');
const bannerButton = (page: Page) => page.getByTestId('presence-banner-slim').getByRole('button');

/** The row's height and the on-screen top of the title block and of the first body element. */
async function layoutOf(page: Page, firstBodyText: string) {
  const rowBox = await row(page).boundingBox();
  const titleBox = await page.getByTestId('page-header-expanded').getByRole('heading', { level: 1 }).boundingBox();
  const bodyBox = await page.locator('.crowi-content-boundary').getByText(firstBodyText, { exact: true }).first().boundingBox();
  if (!rowBox || !titleBox || !bodyBox) throw new Error('layout boxes are not available');
  return { row: rowBox.height, title: titleBox.y, body: bodyBox.y };
}

async function expectSameLayout(page: Page, firstBodyText: string, before: Awaited<ReturnType<typeof layoutOf>>, when: string) {
  const after = await layoutOf(page, firstBodyText);
  expect(Math.abs(after.row - before.row), `row height ${when}`).toBeLessThanOrEqual(1);
  expect(Math.abs(after.title - before.title), `title position ${when}`).toBeLessThanOrEqual(1);
  expect(Math.abs(after.body - before.body), `body position ${when}`).toBeLessThanOrEqual(1);
}

/** userB joins and leaves; `whileThere` runs with the banner shown. */
async function withSecondViewer(reader: Page, viewer: Page, path: string, whileThere: () => Promise<void>): Promise<void> {
  const other = await viewer.context().newPage();
  await other.goto(path);
  await expect(bannerButton(reader)).toBeVisible({ timeout: PRESENCE_TIMEOUT_MS });
  await whileThere();
  await other.close();
  await expect(bannerButton(reader)).toHaveCount(0, { timeout: PRESENCE_TIMEOUT_MS });
}

async function expectSlimGeometry(page: Page): Promise<void> {
  const button = bannerButton(page);
  const buttonBox = await button.boundingBox();
  const avatarBox = await button.locator('[data-slot="avatar"]').first().boundingBox();
  if (!buttonBox || !avatarBox) throw new Error('banner boxes are not available');
  expect(buttonBox.height).toBeGreaterThanOrEqual(23);
  expect(buttonBox.height).toBeLessThanOrEqual(25);
  expect(await button.evaluate((el) => getComputedStyle(el).borderRadius)).toBe('8px');
  expect(avatarBox.width).toBeCloseTo(18, 0);
  // 1px border + 2px padding on each side.
  expect(Math.abs(avatarBox.y - buttonBox.y - 3), 'space above the avatar').toBeLessThanOrEqual(0.5);
  expect(Math.abs(buttonBox.y + buttonBox.height - (avatarBox.y + avatarBox.height) - 3), 'space below the avatar').toBeLessThanOrEqual(0.5);
}

/** The sticky header: its second row clear of the bottom edge, and each avatar's white ring the circle of its avatar. */
async function expectCompactHeaderFits(page: Page): Promise<void> {
  // The document scrolls smoothly by default; measuring or scrolling back mid-animation races it.
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }));
  const items = page.getByTestId('live-presence-row').locator('li');
  await expect(items.first()).toBeVisible();
  const barBox = await page.getByTestId('page-header-compact').boundingBox();
  const rowBox = await page.getByTestId('live-presence-row').locator('xpath=../..').boundingBox();
  if (!barBox || !rowBox) throw new Error('compact header boxes are not available');
  expect(barBox.y + barBox.height - (rowBox.y + rowBox.height), 'space under the second row').toBeGreaterThanOrEqual(3);
  for (const item of await items.all()) {
    const itemBox = await item.boundingBox();
    const avatarBox = await item.locator('[data-slot="avatar"]').boundingBox();
    if (!itemBox || !avatarBox) throw new Error('avatar boxes are not available');
    expect(Math.abs(itemBox.height - avatarBox.height), 'ring height').toBeLessThanOrEqual(0.5);
    expect(Math.abs(itemBox.y - avatarBox.y), 'ring top').toBeLessThanOrEqual(0.5);
  }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(page.getByTestId('page-header-compact')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
}

test('legacy: the banner fits the row with the chip and TOC, and viewers come and go without moving the page', async ({ userAPage, userBPage }) => {
  test.skip(authority !== 'legacy', 'the legacy half');
  test.setTimeout(150_000);

  const path = uniquePath('legacy');
  await createPageViaApi(userAPage.context(), {
    path,
    body: `## Section one\n\nFirst paragraph.\n\n## Section two\n\nSecond paragraph.\n\n## Section three\n\n${'Third paragraph.\n\n'.repeat(30)}`,
  });

  for (const width of [1279, 1280]) {
    await test.step(`${width}px`, async () => {
      await userAPage.setViewportSize({ width, height: 800 });
      await userAPage.goto(path);
      await expect(row(userAPage).getByRole('combobox')).toBeVisible();
      await userAPage.waitForLoadState('networkidle');
      const before = await layoutOf(userAPage, 'Section one');

      await withSecondViewer(userAPage, userBPage, path, async () => {
        await expectSameLayout(userAPage, 'Section one', before, 'with a second viewer');
        if (width === 1280) {
          await expectSlimGeometry(userAPage);
          await expectCompactHeaderFits(userAPage);
        }
      });
      await expectSameLayout(userAPage, 'Section one', before, 'after that viewer left');
    });
  }
});

test('model: a row holding only presence stays 24px when viewers come and go', async ({ userAPage, userBPage }) => {
  test.skip(authority !== 'model', 'the model half');
  test.setTimeout(90_000);

  const path = uniquePath('model');
  await createPageViaApi(userAPage.context(), { path, body: 'First paragraph.\n' });

  await userAPage.setViewportSize({ width: 1280, height: 800 });
  await userAPage.goto(path);
  await expect(row(userAPage)).toBeAttached();
  await userAPage.waitForLoadState('networkidle');
  const before = await layoutOf(userAPage, 'First paragraph.');
  expect(before.row).toBeGreaterThanOrEqual(23.5);
  expect(before.row).toBeLessThanOrEqual(24.5);

  await withSecondViewer(userAPage, userBPage, path, async () => {
    await expectSameLayout(userAPage, 'First paragraph.', before, 'with a second viewer');
  });
  await expectSameLayout(userAPage, 'First paragraph.', before, 'after that viewer left');
});

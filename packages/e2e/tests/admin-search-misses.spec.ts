import type { BrowserContext, Page, Response } from '@playwright/test';
import { accessTokenFromContext } from '../src/api';
import { E2E_API_URL, e2eUsers, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * feature-search-miss-recording — only committed searches are recorded, and
 * the `/admin/search-misses` screen lists them without horizontal scroll or
 * motion of its own.
 */

const SEARCH_INPUT = /^(Search keyword\.\.\.|キーワードを入力\.\.\.)$/;
const HEADER_INPUT = /^(Search pages|ページを検索)$/;

async function adminApi(context: BrowserContext, path: string, init: { method?: string; body?: object } = {}) {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} failed: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

/** Recorded queries starting with `prefix`, with how often each was recorded. */
async function recordedCounts(context: BrowserContext, prefix: string): Promise<Record<string, number>> {
  const body = (await adminApi(context, '/admin/search-misses/queries?zeroOnly=false&limit=200')) as { data: Array<{ query: string; count: number }> };
  return Object.fromEntries(body.data.filter((group) => group.query.startsWith(prefix)).map((group) => [group.query, group.count]));
}

const searchResponse = (page: Page, q: string, preview: boolean) =>
  page.waitForResponse((res: Response) => {
    const url = new URL(res.url());
    return url.pathname === '/api/search' && url.searchParams.get('q') === q && url.searchParams.has('preview') === preview;
  });

test.describe('search miss recording', () => {
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    await adminApi(context, '/admin/search-misses', { method: 'PUT', body: { enabled: true, retentionDays: 90 } });
    await adminApi(context, '/admin/search-misses/queries', { method: 'DELETE' });
    await context.close();
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    await adminApi(context, '/admin/search-misses', { method: 'PUT', body: { enabled: false } });
    await adminApi(context, '/admin/search-misses/queries', { method: 'DELETE' });
    await context.close();
  });

  test('records only committed searches and lists them', async ({ adminPage, userAPage }) => {
    const run = `miss${Date.now()}`;
    const typed = `${run}typed`;
    const committed = `${run}committed`;
    const bar = `${run}bar`;
    const foo = `${run}foo`;

    await test.step('typing in the header and on /_search records nothing', async () => {
      await userAPage.goto(`/user/${e2eUsers.userA.username}`);
      const header = userAPage.getByRole('searchbox', { name: HEADER_INPUT });
      await header.click();
      const suggested = searchResponse(userAPage, typed, true);
      await header.fill(typed);
      await suggested;

      await userAPage.goto('/_search');
      const input = userAPage.getByRole('searchbox', { name: SEARCH_INPUT });
      const previewed = searchResponse(userAPage, committed, true);
      await input.fill(committed);
      await previewed;
      await expect(userAPage).toHaveURL(`/_search?q=${committed}&preview=1`);

      const reloaded = searchResponse(userAPage, committed, true);
      await userAPage.reload();
      await reloaded;
    });

    await test.step('Enter commits the typed search', async () => {
      const confirmed = searchResponse(userAPage, committed, false);
      await userAPage.getByRole('searchbox', { name: SEARCH_INPUT }).press('Enter');
      await confirmed;
      await expect(userAPage).toHaveURL(`/_search?q=${committed}`);
    });

    await test.step('searching from the header records each committed query', async () => {
      const header = userAPage.getByRole('searchbox', { name: HEADER_INPUT });
      for (const query of [bar, foo]) {
        const sent = searchResponse(userAPage, query, false);
        await header.click();
        await header.fill(query);
        await header.press('Enter');
        await sent;
        await expect(userAPage).toHaveURL(`/_search?q=${query}`);
      }
    });

    await expect.poll(() => recordedCounts(adminPage.context(), run)).toEqual({ [committed]: 1, [bar]: 1, [foo]: 1 });

    await adminPage.goto('/admin/search-misses');
    const list = adminPage.getByTestId('search-miss-list');
    await expect(list.getByText(committed, { exact: true })).toBeVisible();
    await expect(list.getByText(typed, { exact: true })).toHaveCount(0);
  });

  test('fits 320px and 1280px screens and adds no motion of its own', async ({ adminPage }) => {
    const long = `${`long${Date.now()}`}${'x'.repeat(200)}`.slice(0, 200);
    await adminApi(adminPage.context(), `/search?q=${long}`);
    await expect.poll(() => recordedCounts(adminPage.context(), long)).toEqual({ [long]: 1 });

    await adminPage.setViewportSize({ width: 320, height: 800 });
    await adminPage.goto('/admin/search-misses');
    const row = adminPage.getByTitle(long);
    await expect(row).toBeVisible();

    const sizes = await adminPage.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(sizes.scroll).toBeLessThanOrEqual(sizes.client);
    expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

    // The rows and the explanatory text this screen adds; the shared primitives keep their own transitions.
    const moving = await adminPage
      .locator('[data-testid="search-miss-list"], [data-testid="search-miss-list"] *, main ul.list-disc, main ul.list-disc li, main form')
      .evaluateAll(
        (elements) =>
          elements.filter((el) => {
            const style = getComputedStyle(el);
            return style.animationName !== 'none' || style.transitionDuration.split(',').some((value) => parseFloat(value) > 0);
          }).length,
      );
    expect(moving).toBe(0);

    // The two-column layout from `lg` up must not grow to the width of an unwrapped query.
    await adminPage.setViewportSize({ width: 1280, height: 800 });
    await expect(row).toBeVisible();
    const wide = await adminPage.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(wide.scroll).toBeLessThanOrEqual(wide.client);
  });
});

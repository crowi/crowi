import { createFeedViaApi, createPageViaApi, updatePageViaApi } from '../src/api';
import { storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * The feed reading screen on a narrow viewport shows either the list or the open page, so the browser's
 * Back has to lead from the page to the list.
 */

const NARROW_VIEWPORT = { width: 390, height: 844 };
/** `feeds.reader.list_label` (en/ja). */
const LIST_LABEL = /^(Page list|記事の一覧)$/;
/** `sidebar.toggle` (en/ja). */
const SIDEBAR_TOGGLE = /^(Open sidebar|サイドバーを開く)$/;
/** `feeds.reader.pane_label` (en/ja). */
const PANE_LABEL = /^(Page content|本文)$/;

test.describe('feed reading screen (narrow viewport)', () => {
  test('opening a page from the list and pressing Back returns to the list', async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.userA, viewport: NARROW_VIEWPORT });
    // Written by another user, so the page is unread for the reader.
    const author = await browser.newContext({ storageState: storageStatePath.userB });
    const stamp = Date.now();
    const prefix = `/e2e-feed-reader-${stamp}/`;
    const title = `entry-${stamp}`;
    const pageId = await createPageViaApi(author, { path: `${prefix}${title}`, body: `Body of ${title}` });
    const feedId = await createFeedViaApi(context, { name: `E2E reader ${stamp}`, pathPrefix: prefix });

    const page = await context.newPage();
    await page.goto(`/_feeds/${feedId}`);

    const list = page.getByRole('region', { name: LIST_LABEL });
    const pane = page.getByRole('region', { name: PANE_LABEL });
    const row = list.getByRole('button', { name: new RegExp(title) });
    await expect(row).toBeVisible();

    await row.click();
    await expect(page).toHaveURL(new RegExp(`/_feeds/${feedId}\\?page=${pageId}$`));
    await expect(pane.getByText(`Body of ${title}`)).toBeVisible();
    await expect(list).toBeHidden();

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/_feeds/${feedId}$`));
    await expect(row).toBeVisible();
    await expect(pane).toBeHidden();

    // The screen has no left rail, so the header's drawer is its way to the sidebar.
    await page.getByRole('button', { name: SIDEBAR_TOGGLE }).click();
    await expect(page.getByRole('dialog').getByRole('link', { name: new RegExp(`E2E reader ${stamp}`) })).toBeVisible();

    await author.close();
    await context.close();
  });
});

test.describe('feed reading screen (updated page)', () => {
  test('shows what changed since it was read, then marks it in the full text', async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.userA });
    const author = await browser.newContext({ storageState: storageStatePath.userB });
    const stamp = Date.now();
    const prefix = `/e2e-feed-changes-${stamp}/`;
    const title = `entry-${stamp}`;
    const body = (first: string, last: string) =>
      `## Background\n\nUnchanged paragraph.\n\n## Decision\n\n${first}\n\nAnother unchanged paragraph.\n\n## Rest\n\n${last}`;
    const pageId = await createPageViaApi(author, { path: `${prefix}${title}`, body: body('Keep for sixty days.', 'Send it weekly.') });
    const feedId = await createFeedViaApi(context, { name: `E2E changes ${stamp}`, pathPrefix: prefix });

    const page = await context.newPage();
    const list = page.getByRole('region', { name: LIST_LABEL });
    const pane = page.getByRole('region', { name: PANE_LABEL });
    const row = list.getByRole('button', { name: new RegExp(title) });
    const marked = page.waitForResponse((response) => response.url().endsWith('/api/pages/read') && response.ok());
    await page.goto(`/_feeds/${feedId}`);
    await row.click();
    await marked;

    await updatePageViaApi(author, { pageId, body: body('Keep for forty days.', 'Send it daily.') });
    await page.goto(`/_feeds/${feedId}?page=${pageId}`);

    await expect(pane.getByRole('button', { name: /^(Changes only|変更箇所だけ)$/ })).toHaveAttribute('aria-pressed', 'true');
    const changes = pane.locator('[data-ch]');
    await expect(changes).toHaveCount(2);
    await expect(pane.getByRole('button', { name: /^(Show unchanged part|変わっていない部分を表示)$/ }).first()).toBeVisible();

    await pane.getByRole('button', { name: /^(Full text|全文)$/ }).click();
    await expect(pane.getByText('Another unchanged paragraph.')).toBeVisible();
    await expect(changes).toHaveCount(2);
    expect(await changes.first().evaluate((element) => getComputedStyle(element, '::before').borderLeftWidth)).toBe('3px');

    await page.keyboard.press('c');
    await expect(changes.first()).toBeFocused();
    await page.keyboard.press('c');
    await expect(changes.nth(1)).toBeFocused();

    await author.close();
    await context.close();
  });
});

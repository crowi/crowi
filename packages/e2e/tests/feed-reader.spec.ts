import { createFeedViaApi, createPageViaApi } from '../src/api';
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

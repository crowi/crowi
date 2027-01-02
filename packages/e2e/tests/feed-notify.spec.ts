import { createFeedViaApi } from '../src/api';
import { storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/** The notification settings of a feed, on a wiki with no Slack connected. */

const PHONE_VIEWPORT = { width: 320, height: 800 };
/** `feeds.notify.title` (en/ja). */
const TITLE = /^(Notifications|通知)$/;
/** `feeds.notify.channel` (en/ja). */
const CHANNEL = /^(Channel|チャンネル)$/;
/** `feeds.notify.channel_unavailable` (en/ja). */
const UNAVAILABLE = /(update the Slack app|Slack アプリの更新)/;
/** `feeds.notify.crowi` (en/ja). */
const CROWI_SWITCH = /^(Crowi notifications|Crowi の通知)$/;
/** `feeds.notify.slack_switch` (en/ja). */
const SLACK_SWITCH = /^(Slack notifications|Slack への通知)$/;
/** `feeds.builder.save` (en/ja). */
const SAVE = /^(Save|保存)$/;
/** `feeds.notify.saved` (en/ja). */
const SAVED = /(Notification settings saved|通知の設定を保存しました)/;

test.describe('feed notification settings', () => {
  test('the owner keeps the Crowi switch, and someone else can only look at the Slack settings', async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.userA, viewport: PHONE_VIEWPORT });
    const other = await browser.newContext({ storageState: storageStatePath.userB, viewport: PHONE_VIEWPORT });
    const stamp = Date.now();
    const feedId = await createFeedViaApi(context, { name: `E2E notify ${stamp}`, pathPrefix: `/e2e-feed-notify-${stamp}/` });
    // Someone else reaches the screen only for a shared feed.
    const shared = await createFeedViaApi(context, { name: `E2E notify shared ${stamp}`, pathPrefix: `/e2e-feed-notify-${stamp}/`, visibility: 'workspace' });

    const page = await context.newPage();
    await page.goto(`/_feeds/${feedId}/notify`);
    await expect(page.getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
    await expect(page.getByRole('combobox', { name: CHANNEL })).toBeDisabled();
    await expect(page.getByText(UNAVAILABLE)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE_VIEWPORT.width);

    const crowi = page.getByRole('switch', { name: CROWI_SWITCH });
    await crowi.click();
    await page.getByRole('button', { name: SAVE }).click();
    await expect(page.getByText(SAVED)).toBeVisible();
    await page.reload();
    await expect(crowi).toHaveAttribute('aria-checked', 'true');

    const reader = await other.newPage();
    await reader.goto(`/_feeds/${shared}/notify`);
    await expect(reader.getByRole('switch', { name: SLACK_SWITCH })).toBeDisabled();
    await expect(reader.getByRole('switch', { name: CROWI_SWITCH })).toBeEnabled();
    // The owner is named in the line about who may change it.
    await expect(reader.getByText(/(created this feed|フィードを作った)/)).toContainText('E2E User A');
    await expect(reader.getByText(UNAVAILABLE)).toBeHidden();

    await other.close();
    await context.close();
  });
});

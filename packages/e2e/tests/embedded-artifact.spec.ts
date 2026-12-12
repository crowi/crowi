import type { BrowserContext } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, updatePageViaApi } from '../src/api';
import { E2E_API_URL, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * An HTML artifact uploaded as an attachment and linked on a line of its own
 * runs as a frame inside the Markdown body. Delivery needs configuring; the
 * admin setting is switched to same-origin for the test and restored after.
 */
const ARTIFACT_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body><p>hello from the embedded e2e</p></body></html>';

interface ArtifactSettings {
  sameOriginEnabled: boolean;
  allowWebFonts: boolean;
  maxBytes: number;
}

async function api(context: BrowserContext, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${await accessTokenFromContext(context)}`);
  const response = await fetch(`${E2E_API_URL}/api${path}`, { ...init, headers });
  if (!response.ok) throw new Error(`/api${path} ${init.method ?? 'GET'} failed: HTTP ${response.status} ${await response.text()}`);
  return response;
}

async function readArtifactSettings(context: BrowserContext): Promise<ArtifactSettings> {
  return ((await (await api(context, '/admin/artifact')).json()) as { settings: ArtifactSettings }).settings;
}

async function writeArtifactSettings(context: BrowserContext, settings: ArtifactSettings): Promise<void> {
  await api(context, '/admin/artifact', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
}

async function uploadArtifact(context: BrowserContext, pageId: string): Promise<{ id: string; markdown: string }> {
  const form = new FormData();
  form.append('artifact', 'true');
  form.append('file', new Blob([ARTIFACT_HTML], { type: 'text/html' }), 'chart.html');
  const body = (await (await api(context, `/pages/${pageId}/attachments`, { method: 'POST', body: form })).json()) as {
    attachment: { _id: string };
    markdown: string;
  };
  return { id: body.attachment._id, markdown: body.markdown };
}

test.describe('embedded artifact', () => {
  let original: ArtifactSettings | null = null;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    try {
      original = await readArtifactSettings(context);
      await writeArtifactSettings(context, { ...original, sameOriginEnabled: true });
    } finally {
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    if (!original) return;
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    try {
      await writeArtifactSettings(context, original);
    } finally {
      await context.close();
    }
  });

  test('runs inside the body, opens full screen without reloading, reloads on request, and degrades to a link once deleted', async ({ userAPage }) => {
    const context = userAPage.context();
    const pageId = await createPageViaApi(context, { path: `/e2e/embedded-artifact/${Date.now()}`, body: '# Embedded' });
    const attachment = await uploadArtifact(context, pageId);
    await updatePageViaApi(context, { pageId, body: `# Embedded\n\nBefore the chart.\n\n${attachment.markdown}\n\nAfter the chart.\n` });

    await userAPage.goto(`/${pageId}`);
    const embed = userAPage.locator('[data-crowi-content-boundary="document"] [data-testid="embedded-artifact"]');
    const content = embed.frameLocator('iframe').frameLocator('iframe').locator('p');
    await expect(content).toHaveText('hello from the embedded e2e', { timeout: 30_000 });

    // A property set from here survives only as long as this document does.
    const mark = () => content.evaluate((element) => element.setAttribute('data-e2e-mark', 'kept'));
    await mark();

    await embed.getByRole('button', { name: /^(開く|Open)$/ }).click();
    await expect.poll(() => userAPage.evaluate(() => document.fullscreenElement !== null)).toBe(true);
    await expect(content).toHaveAttribute('data-e2e-mark', 'kept');
    await embed.getByRole('button', { name: /^(元に戻す|Restore)$/ }).click();
    await expect.poll(() => userAPage.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await expect(content).toHaveAttribute('data-e2e-mark', 'kept');

    await embed.getByRole('button', { name: /^(再読み込み|Reload)$/ }).click();
    await expect(content).not.toHaveAttribute('data-e2e-mark', 'kept');
    await expect(content).toHaveText('hello from the embedded e2e', { timeout: 30_000 });

    await api(context, `/attachments/${attachment.id}`, { method: 'DELETE' });
    await userAPage.reload();
    await expect(embed.getByText(/この埋め込みは表示できません|This embed can't be displayed/)).toBeVisible();
    await expect(embed.locator('iframe')).toHaveCount(0);
    await expect(embed.getByRole('link', { name: 'chart.html' })).toHaveAttribute('href', `/api/attachments/${attachment.id}`);
  });
});

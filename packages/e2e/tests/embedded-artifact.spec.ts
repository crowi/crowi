import type { BrowserContext } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, updatePageViaApi } from '../src/api';
import { E2E_API_URL, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * An HTML artifact uploaded as an attachment and linked on a line of its own
 * runs as a frame inside the Markdown body. Delivery needs configuring; the
 * admin setting is switched to same-origin for the test and restored after.
 */
const ARTIFACT_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body><p>hello from the embedded e2e</p><input></body></html>';

/** A chart as an AI writes one: a fragment whose script sets the bar heights through style attributes in markup. */
const CHART_HTML =
  '<style>.b{display:inline-block;width:40px;background:#4a7;margin:4px}</style><div id=c></div><button id=x>add</button>' +
  '<script>let n=[40,80,60];const d=()=>c.innerHTML=n.map(h=>`<span class=b style="height:${h}px"></span>`).join("");x.onclick=()=>{n.push(100);d()};d()</script>';

/** The request runs into the policy; it sits in the head, ahead of the script Crowi adds to listen for that. */
const BLOCKED_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><script>fetch("https://example.invalid/").catch(() => {});</script></head><body><p>partly blocked</p></body></html>';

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

async function uploadArtifact(context: BrowserContext, pageId: string, html = ARTIFACT_HTML): Promise<{ id: string; markdown: string }> {
  const form = new FormData();
  form.append('artifact', 'true');
  form.append('file', new Blob([html], { type: 'text/html' }), 'chart.html');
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

  test('runs inside the body, maximizes within the window without reloading, reloads on request, and degrades to a link once deleted', async ({
    userAPage,
  }) => {
    const context = userAPage.context();
    const pageId = await createPageViaApi(context, { path: `/e2e/embedded-artifact/${Date.now()}`, body: '# Embedded' });
    const attachment = await uploadArtifact(context, pageId);
    await updatePageViaApi(context, { pageId, body: `# Embedded\n\n${'Before the chart.\n\n'.repeat(40)}${attachment.markdown}\n\nAfter the chart.\n` });

    await userAPage.goto(`/${pageId}`);
    const embed = userAPage.locator('[data-crowi-content-boundary="document"] [data-testid="embedded-artifact"]');
    const content = embed.frameLocator('iframe').frameLocator('iframe').locator('p');
    // It starts only near the viewport.
    await embed.scrollIntoViewIfNeeded();
    await expect(content).toHaveText('hello from the embedded e2e', { timeout: 30_000 });

    // A property set from here survives only as long as this document does.
    const mark = () => content.evaluate((element) => element.setAttribute('data-e2e-mark', 'kept'));
    await mark();

    const input = embed.frameLocator('iframe').frameLocator('iframe').locator('input');
    await input.fill('typed');
    const scrollY = () => userAPage.evaluate(() => window.scrollY);
    const maximize = embed.getByRole('button', { name: /^(最大化|Maximize)$/ });
    await maximize.scrollIntoViewIfNeeded();
    const before = await scrollY();
    expect(before).toBeGreaterThan(0);

    await maximize.click();
    const overlay = userAPage.getByRole('dialog', { name: 'chart.html' });
    const viewport = userAPage.viewportSize();
    expect(await overlay.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
    // The corner belongs to the application header when the body's containment holds the overlay in.
    expect(await overlay.evaluate((element) => element.contains(document.elementFromPoint(2, 2)))).toBe(true);
    expect(await userAPage.evaluate(() => document.fullscreenElement)).toBeNull();
    await expect(content).toHaveAttribute('data-e2e-mark', 'kept');

    // Focus inside the artifact: the page hears this Escape only because the artifact forwards it.
    await input.press('Escape');
    await expect(overlay).toHaveCount(0);
    await expect(maximize).toBeFocused();
    await expect(input).toHaveValue('typed');
    await expect(content).toHaveAttribute('data-e2e-mark', 'kept');
    expect(await scrollY()).toBe(before);

    await embed.getByRole('button', { name: /^(再読み込み|Reload)$/ }).click();
    await expect(content).not.toHaveAttribute('data-e2e-mark', 'kept');
    await expect(content).toHaveText('hello from the embedded e2e', { timeout: 30_000 });

    await api(context, `/attachments/${attachment.id}`, { method: 'DELETE' });
    await userAPage.reload();
    await embed.scrollIntoViewIfNeeded();
    await expect(embed.getByText(/この埋め込みは表示できません|This embed can't be displayed/)).toBeVisible();
    await expect(embed.locator('iframe')).toHaveCount(0);
    await expect(embed.getByRole('link', { name: 'chart.html' })).toHaveAttribute('href', `/api/attachments/${attachment.id}`);
  });

  test('shows a chart whose script writes style attributes, and says when the policy blocked something', async ({ userAPage }) => {
    const context = userAPage.context();
    const pageId = await createPageViaApi(context, { path: `/e2e/embedded-chart/${Date.now()}`, body: '# Charts' });
    const chart = await uploadArtifact(context, pageId, CHART_HTML);
    const blocked = await uploadArtifact(context, pageId, BLOCKED_HTML);
    await updatePageViaApi(context, { pageId, body: `# Charts\n\n${chart.markdown}\n\n${blocked.markdown}\n` });
    await userAPage.goto(`/${pageId}`);

    const embeds = userAPage.locator('[data-crowi-content-boundary="document"] [data-testid="embedded-artifact"]');
    const notice = /一部の表示がブロックされました|Part of this content was blocked/;
    // The second is the later one to start, so its notice shows the first had its chance to report one.
    await expect(embeds.nth(1).getByText(notice)).toBeVisible({ timeout: 30_000 });

    const inner = embeds.nth(0).frameLocator('iframe').frameLocator('iframe');
    const heights = () => inner.locator('.b').evaluateAll((bars) => bars.map((bar) => (bar as HTMLElement).offsetHeight));
    await expect.poll(heights).toEqual([40, 80, 60]);
    await inner.locator('button').click();
    await expect.poll(heights).toEqual([40, 80, 60, 100]);
    await expect(embeds.nth(0).getByText(notice)).toHaveCount(0);

    await userAPage.setViewportSize({ width: 375, height: 800 });
    const title = await embeds.nth(0).getByText('chart.html', { exact: true }).boundingBox();
    const controls = await embeds
      .nth(0)
      .getByRole('button', { name: /^(最大化|Maximize)$/ })
      .boundingBox();
    expect(title?.width).toBeGreaterThan(280);
    expect(controls?.y).toBeGreaterThan((title?.y ?? 0) + (title?.height ?? 0));
  });
});

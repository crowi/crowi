import type { Browser, BrowserContext } from '@playwright/test';
import { accessTokenFromContext, updatePageViaApi } from '../src/api';
import { E2E_API_URL, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * The artifact viewer: style attributes apply inside an artifact, and a
 * maximized artifact survives an update of its page (still maximized and in
 * full screen, on the screen named by `location.hash`, at the same scroll
 * position, with a notice that the page was updated).
 *
 * Artifact delivery is switched to same-origin for the file and restored.
 */
const artifactHtml = (version: string) =>
  [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '<style>section { min-height: 3000px; }</style>',
    '</head>',
    '<body>',
    '<p><a href="#two">screen two</a></p>',
    '<section id="screen"></section>',
    '<script>',
    'function show() {',
    `  document.getElementById('screen').textContent = (location.hash === '#two' ? 'screen two' : 'screen one') + ' ${version}';`,
    '}',
    "addEventListener('hashchange', show);",
    'show();',
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');

interface ArtifactSettings {
  sameOriginEnabled: boolean;
  allowWebFonts: boolean;
  maxBytes: number;
}

async function adminArtifactSettings(context: BrowserContext, settings?: ArtifactSettings): Promise<ArtifactSettings> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/admin/artifact`, {
    method: settings ? 'PUT' : 'GET',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    ...(settings ? { body: JSON.stringify(settings) } : {}),
  });
  if (!response.ok) throw new Error(`/api/admin/artifact failed: HTTP ${response.status} ${await response.text()}`);
  return ((await response.json()) as { settings: ArtifactSettings }).settings;
}

let original: ArtifactSettings | null = null;

async function withAdminContext(browser: Browser, run: (context: BrowserContext) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ storageState: storageStatePath.admin });
  try {
    await run(context);
  } finally {
    await context.close();
  }
}

test.beforeAll(async ({ browser }) => {
  await withAdminContext(browser, async (context) => {
    original = await adminArtifactSettings(context);
    await adminArtifactSettings(context, { ...original, sameOriginEnabled: true });
  });
});

test.afterAll(async ({ browser }) => {
  if (!original) return;
  const settings = original;
  await withAdminContext(browser, async (context) => {
    await adminArtifactSettings(context, settings);
  });
});

async function createArtifact(context: BrowserContext, path: string, body: string): Promise<string> {
  const response = await fetch(`${E2E_API_URL}/api/pages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await accessTokenFromContext(context)}`,
      'content-type': 'application/json',
      'X-Crowi-Page-Content-Type': 'artifact',
    },
    body: JSON.stringify({ path, body, grant: 1 }),
  });
  expect(response.ok, await response.clone().text()).toBe(true);
  return ((await response.json()) as { page: { _id: string } }).page._id;
}

const BAR_CHART = `<!doctype html><html><head><meta charset="utf-8">
<script>
window.violations = 0;
addEventListener('securitypolicyviolation', () => { window.violations += 1; });
</script>
<style>.b{display:inline-block;width:40px;background:#4a7}</style></head><body>
<div id="c"></div><span class="b" style="height:20px"></span>
<script>
document.getElementById('c').innerHTML = [40, 80, 60].map((h) => '<span class="b" style="height:' + h + 'px"></span>').join('');
</script></body></html>`;

test('style attributes apply in an artifact, in its markup and in what its script writes', async ({ userAPage }) => {
  const path = `/e2e/artifact-style-attribute/${Date.now()}`;
  await createArtifact(userAPage.context(), path, BAR_CHART);
  await userAPage.goto(path);
  const bars = userAPage.frameLocator('iframe[data-frame="current"]').frameLocator('iframe').locator('.b');
  await expect(bars).toHaveCount(4, { timeout: 30_000 });
  expect(await bars.evaluateAll((all) => all.map((bar) => (bar as HTMLElement).offsetHeight))).toEqual([40, 80, 60, 20]);
  expect(await bars.first().evaluate(() => (window as unknown as { violations: number }).violations)).toBe(0);
});

test('a maximized artifact stays on its screen across an update of the page', async ({ userAPage, userBPage }) => {
  const path = `/e2e/artifact-live-update/${Date.now()}`;
  const pageId = await createArtifact(userAPage.context(), path, artifactHtml('v1'));

  // The presence banner appears once both viewers' sockets are up, so the
  // update cannot be published before the reader is listening for it.
  await Promise.all([userAPage.goto(path), userBPage.goto(path)]);
  await expect(userAPage.locator('[data-testid="presence-banner-slim"] button')).toBeVisible({ timeout: 30_000 });
  const artifact = userAPage.frameLocator('iframe[data-frame="current"]').frameLocator('iframe');
  const screen = artifact.locator('#screen');
  await expect(screen).toHaveText('screen one v1', { timeout: 30_000 });

  await userAPage.getByRole('button', { name: /^(最大化|Maximize)$/ }).click();
  await userAPage.getByRole('button', { name: /^(全画面|Full screen)$/ }).click();
  const fullscreen = () => userAPage.evaluate(() => document.fullscreenElement?.getAttribute('data-testid'));
  await expect.poll(fullscreen).toBe('artifact-running');
  await artifact.getByRole('link', { name: 'screen two' }).click();
  await expect(screen).toHaveText('screen two v1');
  await screen.evaluate(() => window.scrollTo(0, 600));

  await updatePageViaApi(userBPage.context(), { pageId, body: artifactHtml('v2') });

  await expect(screen).toHaveText('screen two v2', { timeout: 30_000 });
  await expect(userAPage.getByRole('dialog')).toBeVisible();
  expect(await fullscreen()).toBe('artifact-running');
  await expect(userAPage.locator('iframe[data-frame]')).toHaveCount(1);
  await expect.poll(() => screen.evaluate(() => [window.location.hash, window.scrollY])).toEqual(['#two', 600]);
  await expect(userAPage.getByTestId('artifact-update-notice')).toBeVisible();
});

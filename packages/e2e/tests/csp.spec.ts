import type { BrowserContext, Page, Response, Route } from '@playwright/test';
import {
  accessTokenFromContext,
  createPageViaApi,
  loginViaApi,
  readSecuritySettingsViaApi,
  setHtmlSanitizationViaApi,
  updatePageViaApi,
  uploadAttachmentViaApi,
} from '../src/api';
import { loginViaUI } from '../src/auth';
import { E2E_API_URL, E2E_WEB_PROD, E2E_WEB_URL, e2eUsers, storageStatePath } from '../src/config';
import { watchCspViolations } from '../src/csp';
import { expect, test } from '../src/fixtures';
import { EditorPage } from '../src/pages/editor-page';

/**
 * feature-web-restrictive-csp — the app-wide Content-Security-Policy, in a real
 * browser. Runs under `next dev` and, with `E2E_WEB_PROD=1`, a production
 * build. The suite is split-origin (web :4291, api :4290), so the same-origin
 * policy is not exercised here.
 */

const CSP_HEADER = 'content-security-policy';
const EMBED_ORIGIN = 'https://e2e-csp-embed.example';
const IDP_ORIGIN = 'https://e2e-csp-idp.example';
const IMAGE_HOST = 'e2e-csp-image.example';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

const uniquePath = (label: string) => `/e2e/csp/${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

function policyOf(response: Response | null): string {
  if (!response) throw new Error('navigation returned no response');
  return response.headers()[CSP_HEADER] ?? '';
}

function nonceOf(response: Response | null): string {
  const nonce = policyOf(response).match(/'nonce-([^']+)'/)?.[1];
  if (!nonce) throw new Error(`no nonce in the policy: ${policyOf(response)}`);
  return nonce;
}

/** Inline `<script>`s of the served document, as `[attributes, body]`. */
function inlineScripts(html: string): Array<[string, string]> {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .map((match): [string, string] => [match[1] ?? '', match[2] ?? ''])
    .filter(([attributes]) => !/\ssrc=/.test(attributes));
}

async function adminApi(context: BrowserContext, path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${await accessTokenFromContext(context)}`);
  const response = await fetch(`${E2E_API_URL}/api${path}`, { ...init, headers });
  if (!response.ok) throw new Error(`/api${path} failed: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

async function fulfillJson(route: Route, body: unknown): Promise<void> {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': E2E_WEB_URL, 'access-control-allow-credentials': 'true' },
    body: JSON.stringify(body),
  });
}

async function stubProviders(page: Page): Promise<void> {
  await page.route(`${E2E_API_URL}/api/auth/providers`, (route) => fulfillJson(route, { providers: [{ name: 'e2e-idp', buttonLabel: 'E2E IdP' }] }));
}

async function imagesLoaded(page: Page, selector: string): Promise<void> {
  await expect
    .poll(() => page.locator(selector).evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0)), { timeout: 30_000 })
    .toBe(true);
}

test.describe('content security policy', () => {
  test('login document: enforcing header, every inline script carries the nonce, no eval violation', async ({ page }) => {
    const violations = await watchCspViolations(page);
    const response = await page.goto('/login');
    await expect(page.locator('#email')).toBeVisible();
    await page.waitForLoadState('networkidle');

    expect(response?.headers()['content-security-policy-report-only']).toBeUndefined();
    expect(policyOf(response)).toContain("frame-ancestors 'none'");
    if (E2E_WEB_PROD) expect(policyOf(response)).not.toContain("'unsafe-eval'");

    const nonce = nonceOf(response);
    const scripts = inlineScripts((await response?.text()) ?? '');
    expect(scripts.filter(([attributes]) => !attributes.includes(`nonce="${nonce}"`))).toEqual([]);
    const bodies = scripts.map(([, body]) => body).join('\n');
    // Next's bootstrap, window.__ENV, zod jitless, reading width, next-themes.
    for (const marker of ['self.__next_f', 'window.__ENV=', '__zod_globalConfig', 'data-reading-width', 'prefers-color-scheme']) {
      expect(bodies, marker).toContain(marker);
    }
    expect(violations()).toEqual([]);

    const second = await page.reload();
    expect(nonceOf(second)).not.toBe(nonce);
  });

  test('a signed-in page and the 404 document nonce their inline scripts', async ({ userAPage }) => {
    const violations = await watchCspViolations(userAPage);
    for (const path of ['/', '/files/a/b']) {
      const response = await userAPage.goto(path);
      if (path !== '/') await expect(userAPage.getByText('This page could not be found.')).toBeVisible();
      await userAPage.waitForLoadState('networkidle');
      const nonce = nonceOf(response);
      const scripts = inlineScripts((await response?.text()) ?? '');
      expect(scripts.length, path).toBeGreaterThan(0);
      expect(
        scripts.filter(([attributes]) => !attributes.includes(`nonce="${nonce}"`)),
        path,
      ).toEqual([]);
    }
    expect(violations()).toEqual([]);
  });

  test('rendered content: KaTeX, Mermaid, code, link card, external and data images', async ({ userAPage }) => {
    test.setTimeout(120_000);
    const violations = await watchCspViolations(userAPage);
    await userAPage.route(
      (url) => url.hostname === IMAGE_HOST,
      (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }),
    );
    const path = uniquePath('content');
    await createPageViaApi(userAPage.context(), {
      path,
      body: [
        '# CSP content',
        '',
        'Inline math: $x^2 + y^2 = z^2$',
        '',
        '```mermaid',
        'flowchart TD',
        '  A --> B',
        '```',
        '',
        '```js',
        'const shiki = 1;',
        '```',
        '',
        `![https](https://${IMAGE_HOST}/a.png)`,
        '',
        `![http](http://${IMAGE_HOST}/b.png)`,
        '',
        '@[card](https://e2e-csp-card.invalid/)',
        '',
      ].join('\n'),
    });

    await userAPage.goto(path);
    await expect(userAPage.locator('.katex').first()).toBeVisible();
    await expect(userAPage.locator('[data-crowi-renderer-state="ready"] img').first()).toBeVisible({ timeout: 60_000 });
    await imagesLoaded(userAPage, '.crowi-prose img');
    await userAPage.evaluate(() => document.fonts.ready.then(() => undefined));
    await userAPage.waitForLoadState('networkidle');
    expect(violations()).toEqual([]);
  });

  test('editor with collab, save toast, history diff and overlays', async ({ userAPage }) => {
    test.setTimeout(120_000);
    const violations = await watchCspViolations(userAPage);
    const path = uniquePath('editor');
    const pageId = await createPageViaApi(userAPage.context(), { path, body: '# CSP editor\n\nfirst' });
    await updatePageViaApi(userAPage.context(), { pageId, body: '# CSP editor\n\nsecond' });

    await userAPage.goto(`/_history?path=${encodeURIComponent(path)}`);
    await expect(userAPage.getByText('second').first()).toBeVisible({ timeout: 30_000 });
    expect(violations()).toEqual([]);

    const editor = new EditorPage(userAPage);
    await editor.openSharedPage(pageId);
    await editor.appendText('\ncollab over the policy');
    await editor.clickSave();
    await expect(userAPage.getByText(/^(Saved|保存しました)$/).first()).toBeVisible({ timeout: 30_000 });

    await userAPage.goto(path);
    await userAPage.getByRole('button', { name: new RegExp(e2eUsers.userA.name) }).click();
    await expect(userAPage.getByRole('menu')).toBeVisible();
    await userAPage.keyboard.press('Escape');
    expect(violations()).toEqual([]);
  });

  test('attachments: PDF preview dialog, avatar crop and upload', async ({ userAPage }) => {
    test.setTimeout(120_000);
    const violations = await watchCspViolations(userAPage);
    const path = uniquePath('pdf');
    const pageId = await createPageViaApi(userAPage.context(), { path, body: '# CSP pdf' });
    const { url } = await uploadAttachmentViaApi(userAPage.context(), { pageId, fileName: 'csp.pdf', contentType: 'application/pdf', data: PDF });
    await updatePageViaApi(userAPage.context(), { pageId, body: `# CSP pdf\n\n[csp preview](${url})\n` });

    await userAPage.goto(path);
    await userAPage.getByRole('link', { name: 'csp preview' }).click();
    const preview = userAPage.getByRole('dialog').locator('iframe');
    await expect(preview).toBeVisible();
    await userAPage.waitForLoadState('networkidle');
    expect(violations()).toEqual([]);

    await userAPage.goto('/me');
    await userAPage.locator('input[type="file"]').setInputFiles({ name: 'square.png', mimeType: 'image/png', buffer: PNG_1X1 });
    const dialog = userAPage.getByRole('dialog');
    await expect(dialog.getByTestId('cropper')).toBeVisible();
    await dialog.getByRole('button', { name: /^(Set image|この内容で設定)$/ }).click();
    await expect(dialog).toBeHidden();
    const deleteButton = userAPage.getByRole('button', { name: /^(Delete|削除)$/ });
    await expect(deleteButton).toBeVisible();
    await userAPage.waitForLoadState('networkidle');
    expect(violations()).toEqual([]);

    // user-a is shared with the other specs.
    userAPage.once('dialog', (confirm) => confirm.accept());
    const deleted = userAPage.waitForResponse((response) => response.request().method() === 'DELETE' && response.ok());
    await deleteButton.click();
    await deleted;
  });

  test.describe('settings-dependent content', () => {
    let artifact: unknown;
    let sanitization: boolean | undefined;

    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext({ storageState: storageStatePath.admin });
      try {
        sanitization = (await readSecuritySettingsViaApi(context)).htmlSanitizationEnabled;
        artifact = ((await adminApi(context, '/admin/artifact')) as { settings: object }).settings;
        await adminApi(context, '/admin/artifact', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...(artifact as object), sameOriginEnabled: true }),
        });
        await setHtmlSanitizationViaApi(context, false);
      } finally {
        await context.close();
      }
    });

    test.afterAll(async ({ browser }) => {
      const context = await browser.newContext({ storageState: storageStatePath.admin });
      try {
        if (sanitization !== undefined) await setHtmlSanitizationViaApi(context, sanitization);
        if (artifact)
          await adminApi(context, '/admin/artifact', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(artifact) });
      } finally {
        await context.close();
      }
    });

    test('embedded artifact and a relaxed-mode iframe', async ({ userAPage }) => {
      test.setTimeout(120_000);
      const violations = await watchCspViolations(userAPage);
      await userAPage.route(`${EMBED_ORIGIN}/**`, (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p id="embed">external embed</p>' }),
      );
      const context = userAPage.context();
      const path = uniquePath('frames');
      const pageId = await createPageViaApi(context, { path, body: '# CSP frames' });
      const form = new FormData();
      form.append('artifact', 'true');
      form.append('file', new Blob(['<!doctype html><p>csp artifact</p>'], { type: 'text/html' }), 'chart.html');
      const uploaded = (await adminApi(context, `/pages/${pageId}/attachments`, { method: 'POST', body: form })) as { markdown: string };
      await updatePageViaApi(context, { pageId, body: `# CSP frames\n\n${uploaded.markdown}\n\n<iframe src="${EMBED_ORIGIN}/embed"></iframe>\n` });

      await userAPage.goto(path);
      const embed = userAPage.getByTestId('embedded-artifact').first();
      await expect(embed.frameLocator('iframe').frameLocator('iframe').locator('p')).toHaveText('csp artifact', { timeout: 30_000 });
      await expect(userAPage.frameLocator(`.crowi-prose iframe[src="${EMBED_ORIGIN}/embed"]`).locator('#embed')).toHaveText('external embed');
      await userAPage.waitForLoadState('networkidle');
      expect(violations()).toEqual([]);
    });
  });

  test('password login, OAuth consent and the device flow', async ({ page }) => {
    test.setTimeout(120_000);
    const violations = await watchCspViolations(page);
    await loginViaUI(page, e2eUsers.userB);

    const callback = 'http://127.0.0.1:51234/callback';
    await page.route(
      (url) => url.href.startsWith(callback),
      (route) => route.fulfill({ status: 200, body: 'ok' }),
    );
    await page.goto(
      `/oauth/authorize?${new URLSearchParams({
        client_id: 'crowi-cli',
        redirect_uri: callback,
        scope: 'pages:read',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        state: 'csp',
      })}`,
    );
    await page.getByRole('button', { name: /^(Authorize|許可する)$/ }).click();
    await page.waitForURL((url) => url.href.startsWith(callback));

    const device = await fetch(`${E2E_API_URL}/api/oauth/device/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'crowi-cli', scope: 'pages:read' }),
    });
    const { user_code: userCode } = (await device.json()) as { user_code: string };
    await page.goto(`/oauth/device?user_code=${encodeURIComponent(userCode)}`);
    await page.getByRole('button', { name: /^(Continue|続ける)$/ }).click();
    await page.getByRole('button', { name: /^(Authorize|許可する)$/ }).click();
    await expect(page.getByText(/return to|戻って/i).first()).toBeVisible();
    expect(violations()).toEqual([]);
  });

  test('federated sign-in start and return', async ({ page }) => {
    const violations = await watchCspViolations(page);
    const session = await loginViaApi(e2eUsers.userB);
    await stubProviders(page);
    await page.route(`${E2E_API_URL}/api/auth/providers/e2e-idp/start**`, (route) =>
      route.fulfill({ status: 302, headers: { location: `${E2E_WEB_URL}/login/complete?code=e2e-code` } }),
    );
    let handoffs = 0;
    await page.route(`${E2E_API_URL}/api/auth/handoff`, async (route) => {
      handoffs += 1;
      await fulfillJson(route, session);
    });

    await page.goto('/login');
    await page.getByRole('button', { name: /E2E IdP/ }).click();
    await page.waitForURL((url) => url.origin === E2E_WEB_URL && !url.pathname.startsWith('/login'));
    await page.waitForLoadState('networkidle');
    expect(handoffs).toBe(1);
    expect(violations()).toEqual([]);
  });

  test('account linking start', async ({ userAPage }) => {
    const violations = await watchCspViolations(userAPage);
    await stubProviders(userAPage);
    await userAPage.route(`${E2E_API_URL}/api/auth/providers/identities`, (route) => fulfillJson(route, { identities: [] }));
    await userAPage.route(`${E2E_API_URL}/api/auth/providers/e2e-idp/link-start`, (route) =>
      fulfillJson(route, { authorizationUrl: `${IDP_ORIGIN}/authorize` }),
    );
    await userAPage.route(`${IDP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>idp</p>' }));

    await userAPage.goto('/me?tab=security');
    await userAPage.getByRole('button', { name: /^(Link|連携する)$/ }).click();
    await userAPage.waitForURL(`${IDP_ORIGIN}/authorize`);
    expect(violations()).toEqual([]);
  });

  test('the crowi-ios custom-scheme approval goes through', async ({ userAPage }) => {
    const violations = await watchCspViolations(userAPage);
    const approval = userAPage.waitForResponse((response) => response.url() === `${E2E_API_URL}/api/oauth/authorize` && response.request().method() === 'POST');
    // The page navigates to the custom scheme only after the POST response; the browser reports that attempt as a request.
    const launch = userAPage.waitForRequest((request) => request.url().startsWith('crowi-ios://callback'));
    await userAPage.goto(
      `/oauth/authorize?${new URLSearchParams({
        client_id: 'crowi-ios',
        redirect_uri: 'crowi-ios://callback',
        scope: 'pages:read',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        state: 'csp',
      })}`,
    );
    const { redirectUri } = (await (await approval).json()) as { redirectUri: string };
    expect(redirectUri.startsWith('crowi-ios://callback')).toBe(true);
    await launch;
    expect(violations()).toEqual([]);
  });

  test('injected script and event handler do not run', async ({ userAPage }) => {
    const violations = await watchCspViolations(userAPage);
    // Injected into the served markup: a script inserted from `evaluate` runs under the debugger's CSP bypass.
    await userAPage.route(`${E2E_WEB_URL}/`, async (route) => {
      const response = await route.fetch();
      const html = await response.text();
      await route.fulfill({
        response,
        body: html.replace(
          '</body>',
          '<script>window.__e2eInjected = true</script><img src="data:image/png;base64,broken" onerror="window.__e2eHandler = true"></body>',
        ),
      });
    });
    await userAPage.goto('/');

    await expect.poll(() => violations().filter(({ detail }) => detail.startsWith('script-src-elem')).length).toBeGreaterThan(0);
    await expect.poll(() => violations().filter(({ detail }) => detail.startsWith('script-src-attr')).length).toBeGreaterThan(0);
    expect(await userAPage.evaluate(() => ['__e2eInjected', '__e2eHandler'].filter((key) => key in window))).toEqual([]);
  });

  test('the static 500 document shows its body and runs no script', async ({ page }) => {
    test.skip(!E2E_WEB_PROD, '`next dev` prerenders nothing');
    const response = await page.goto('/_global-error');
    expect(policyOf(response)).toContain("script-src 'self' 'nonce-");
    await expect(page.getByRole('button', { name: /reload/i })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => '__next_f' in window)).toBe(false);
  });
});

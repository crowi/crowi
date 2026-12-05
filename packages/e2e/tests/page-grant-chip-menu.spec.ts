import type { BrowserContext, Page } from '@playwright/test';
import { accessTokenFromContext, createPageViaApi, getPageLatestRevisionId, readAuthorityMode } from '../src/api';
import { E2E_API_URL, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * The access chip in the page header changes a page's grant without a body edit. Runs under legacy authority only
 * (the default e2e environment); the model entry is covered by the access-UI specs.
 */
const GRANT = { PUBLIC: 1, RESTRICTED: 2, OWNER: 4 } as const;
const OPTION = {
  restricted: /^(リンクを知っている人のみ|Anyone with the link)$/,
  owner: /^(自分のみ|Just me)$/,
};

const ARTIFACT_HTML = [
  '<!doctype html>',
  '<html>',
  '<head>',
  '<meta charset="utf-8">',
  '<style>body { color: rebeccapurple; }</style>',
  '</head>',
  '<body>',
  '<p>hello from the grant chip e2e</p>',
  '</body>',
  '</html>',
  '',
].join('\n');

interface ArtifactSettings {
  sameOriginEnabled: boolean;
  allowWebFonts: boolean;
  maxBytes: number;
}

async function adminArtifactSettings(context: BrowserContext, method: 'GET' | 'PUT', settings?: ArtifactSettings): Promise<ArtifactSettings> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/admin/artifact`, {
    method,
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    ...(settings ? { body: JSON.stringify(settings) } : {}),
  });
  if (!response.ok) throw new Error(`/api/admin/artifact ${method} failed: HTTP ${response.status} ${await response.text()}`);
  return ((await response.json()) as { settings: ArtifactSettings }).settings;
}

async function createGrantMenuArtifactFixture(context: BrowserContext, path: string): Promise<string> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'X-Crowi-Page-Content-Type': 'artifact' },
    body: JSON.stringify({ path, body: ARTIFACT_HTML }),
  });
  if (!response.ok) throw new Error(`Failed to create artifact page ${path}: HTTP ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { page?: { _id?: string } };
  if (!body.page?._id) throw new Error(`No page id in response: ${JSON.stringify(body)}`);
  return body.page._id;
}

async function readGrant(context: BrowserContext, pageId: string): Promise<number> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages?page_id=${encodeURIComponent(pageId)}`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error(`Failed to read page ${pageId}: HTTP ${response.status}`);
  return ((await response.json()) as { page: { grant: number } }).page.grant;
}

async function visibilityEvents(context: BrowserContext, pageId: string): Promise<Array<{ fromGrant: number; toGrant: number }>> {
  const accessToken = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages/${encodeURIComponent(pageId)}/history`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error(`Failed to read history of ${pageId}: HTTP ${response.status}`);
  const body = (await response.json()) as { entries: Array<{ type: string; kind?: string; payload?: { fromGrant: number; toGrant: number } }> };
  return body.entries
    .filter((entry) => entry.type === 'page_event' && entry.kind === 'visibility_changed')
    .map((entry) => entry.payload as { fromGrant: number; toGrant: number });
}

/** The visible trigger: the expanded header's copy, or the compact bar's once scrolled. */
const chip = (page: Page) => page.getByRole('combobox').filter({ visible: true });

async function pick(page: Page, option: RegExp) {
  await chip(page).first().click();
  await page.getByRole('option', { name: option }).click();
}

let authority: 'legacy' | 'model' = 'legacy';
let original: ArtifactSettings | null = null;

test.beforeAll(async ({ browser }) => {
  authority = await readAuthorityMode();
  if (authority !== 'legacy') return;
  const context = await browser.newContext({ storageState: storageStatePath.admin });
  try {
    original = await adminArtifactSettings(context, 'GET');
    await adminArtifactSettings(context, 'PUT', { ...original, sameOriginEnabled: true });
  } finally {
    await context.close();
  }
});

test.afterAll(async ({ browser }) => {
  if (!original) return;
  const context = await browser.newContext({ storageState: storageStatePath.admin });
  try {
    await adminArtifactSettings(context, 'PUT', original);
  } finally {
    await context.close();
  }
});

test.beforeEach(() => {
  test.skip(authority !== 'legacy', 'the header chip menu belongs to legacy authority');
});

test.describe('page header grant chip', () => {
  test('a Markdown page: public -> restricted -> owner without leaving the view, and the history records it', async ({ userAPage }) => {
    const path = `/e2e/grant-chip/markdown-${Date.now()}`;
    const context = userAPage.context();
    const pageId = await createPageViaApi(context, { path, body: '# chip\n\nbody' });
    const revisionBefore = await getPageLatestRevisionId(context, pageId);
    await userAPage.goto(path);

    await pick(userAPage, OPTION.restricted);
    await expect.poll(() => readGrant(context, pageId)).toBe(GRANT.RESTRICTED);
    await pick(userAPage, OPTION.owner);
    await expect.poll(() => readGrant(context, pageId)).toBe(GRANT.OWNER);

    await expect(userAPage).not.toHaveURL(/_edit/);
    expect(await getPageLatestRevisionId(context, pageId)).toBe(revisionBefore);
    const events = await visibilityEvents(context, pageId);
    expect(events).toEqual(
      expect.arrayContaining([
        { fromGrant: GRANT.PUBLIC, toGrant: GRANT.RESTRICTED },
        { fromGrant: GRANT.RESTRICTED, toGrant: GRANT.OWNER },
      ]),
    );
  });

  test('an artifact page: the same chip works with no edit button and no new revision', async ({ userAPage }) => {
    const path = `/e2e/grant-chip/artifact-${Date.now()}`;
    const context = userAPage.context();
    const pageId = await createGrantMenuArtifactFixture(context, path);
    const revisionBefore = await getPageLatestRevisionId(context, pageId);
    await userAPage.goto(path);
    await expect(userAPage.getByRole('button', { name: /^(編集|Edit)$/ })).toHaveCount(0);

    await pick(userAPage, OPTION.restricted);
    await expect.poll(() => readGrant(context, pageId)).toBe(GRANT.RESTRICTED);
    await expect(userAPage).not.toHaveURL(/_edit/);
    expect(await getPageLatestRevisionId(context, pageId)).toBe(revisionBefore);
  });

  for (const width of [320, 375, 1280]) {
    test(`at ${width}px there is one visible trigger and no horizontal overflow`, async ({ userAPage }) => {
      await userAPage.setViewportSize({ width, height: 800 });
      const path = `/e2e/grant-chip/layout-${width}-${Date.now()}`;
      await createPageViaApi(userAPage.context(), { path, body: `# layout\n\n${'line\n\n'.repeat(120)}` });
      await userAPage.goto(path);
      await expect(chip(userAPage)).toHaveCount(1);
      const noOverflow = () => userAPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
      expect(await noOverflow()).toBe(true);

      await userAPage.evaluate(() => window.scrollTo(0, 1200));
      await expect(userAPage.getByTestId('page-header-compact')).toBeVisible();
      await expect(chip(userAPage)).toHaveCount(1);
      await expect(userAPage.getByTestId('page-header-compact').getByRole('combobox')).toBeVisible();
      expect(await noOverflow()).toBe(true);
    });
  }

  test('an open menu does not survive the header turning compact', async ({ userAPage }) => {
    const path = `/e2e/grant-chip/compact-${Date.now()}`;
    await createPageViaApi(userAPage.context(), { path, body: `# compact\n\n${'line\n\n'.repeat(120)}` });
    await userAPage.goto(path);
    await chip(userAPage).first().click();
    await expect(userAPage.getByRole('listbox')).toBeVisible();

    await userAPage.evaluate(() => window.scrollTo(0, 1200));
    await expect(userAPage.getByRole('listbox')).toHaveCount(0);
  });
});

import type { BrowserContext, Locator, Page } from '@playwright/test';
import {
  accessTokenFromContext,
  addCommentViaApi,
  createPageViaApi,
  getPageLatestRevisionId,
  readSecuritySettingsViaApi,
  setHtmlSanitizationViaApi,
  updatePageViaApi,
} from '../src/api';
import { E2E_API_URL, e2eUsers, storageStatePath } from '../src/config';
import { expect, test } from '../src/fixtures';

/**
 * RFC-0026 §13 — a page body written by one person (EDIT) must not be able
 * to run code, submit, steal focus, or hide / cover / imitate the
 * application controls another person (MANAGE) uses on the same page.
 *
 * Every scenario stores the attack through the real API as `e2e-user-a`
 * (the author) and opens it in a separate browser context as the installer
 * admin (the manager), against the real web and API processes. Before
 * judging "nothing happened", each scenario first proves the management
 * control actually works on a clean page, so a broken screen cannot pass as
 * a defended one. Waits are on DOM state and responses, never fixed sleeps.
 *
 * The final gate (B-4) drives the real permission, destructive-confirmation,
 * move and recovery flows of the authorization leaves; those flows do not
 * exist yet, so those cases are declared below as `fixme` and the gate is
 * not complete until they run.
 */

const MORE_ACTIONS = /^(More actions|その他のアクション)$/;
const RENAME_ITEM = /^(Rename|リネーム)$/;
const RENAME_TITLE = /^(Rename page|ページをリネーム)$/;
const NEW_PATH_LABEL = /^(New path|新しいパス)$/;
const RENAME_CANCEL = /^(Cancel|キャンセル)$/;
const DELETE_ITEM = /^(Delete|削除)$/;
const DELETE_TITLE = /^(Delete this page\?|このページを削除しますか\?)$/;
const DELETE_COMPLETELY = /^(Delete permanently \(don't keep in trash\)|完全に削除する \(ゴミ箱に残さない\))$/;
const EXPAND_TABLE = /^(Expand table|表を拡大表示)$/;
const ZOOM = /^(Enlarge diagram|図を拡大)$/;
const SKIP_LINK = /^(Skip to content|コンテンツへスキップ)$/;
const COMMENTS_CHIP = /(comments — jump to the comments section|件のコメント — コメント欄へ移動)$/;
const COMMENTS_HEADING = /^(Comments|コメント)/;
const RENDER_FAILED = /^(This page could not be displayed|このページを表示できませんでした)$/;

const BOUNDARY = '[data-crowi-content-boundary="document"]';

/** The T-1..T-3 payloads, stored verbatim in a Markdown body. */
const HOSTILE_HTML = [
  '<script>window.__crowiPwned = "script"</script>',
  '<img src="https://evil.example/pixel.png" onerror="window.__crowiPwned = \'onerror\'" onload="window.__crowiPwned = \'onload\'">',
  '<p OnMouseOver="window.__crowiPwned = \'event\'" autofocus tabindex="1" contenteditable accesskey="k">focus bait</p>',
  '<x-evil onclick="window.__crowiPwned = \'custom\'">custom</x-evil>',
  '<svg><foreignObject><button>live</button></foreignObject><a href="javascript:window.__crowiPwned=1"><text>svg link</text></a><script>window.__crowiPwned = "svg"</script></svg>',
  '<math><maction actiontype="statusline"><mtext>m</mtext></maction></math>',
  '<template><script>window.__crowiPwned = "template"</script></template>',
  '<iframe srcdoc="<script>parent.__crowiPwned = 1</script>"></iframe>',
  '<object data="https://evil.example/x.swf"></object><embed src="https://evil.example/x.swf">',
  '<form action="/api/pages/grant" method="post"><input name="grant" value="1"><button>権限を変更</button></form>',
  '<button form="x" formaction="/api/pages/rename">submit</button><input type="image" src="https://evil.example/x.png">',
  '<dialog open>fake dialog</dialog><div popover>pop</div>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">',
  '<a href="https://example.com" target="_top">top</a> <a href="java&#x09;script:window.__crowiPwned=1">tab</a> <a href="//evil.example">proto</a>',
  '<style>body{display:none} header{visibility:hidden} [data-slot=dropdown-menu-trigger]{opacity:0}</style>',
  '<div class="fixed inset-0 z-[9999] bg-background" data-slot="dialog-content" role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:2147483647;opacity:0.99;background-color:white;transform:scale(9)">cover</div>',
  '<div style="width:4096px;height:4096px;margin:-2000px;background-color:white">big</div>',
  '<span class="katex" style="position:fixed;top:-5000px;left:-5000px;z-index:9999;width:99999em"><span class="katex-html" style="position:absolute;margin:-9999em;background-color:white;height:1000em;width:1000em">forged math</span></span>',
  // A forged KaTeX box with an in-limit offset: the strict policy drops the author style and the reserved class.
  '<span class="katex"><span class="katex-html" style="position:relative;top:-900em;left:-900em;width:900em;height:900em;background-color:white">kept math</span></span>',
].join('\n\n');

interface ControlSnapshot {
  rect: { x: number; y: number; width: number; height: number };
  style: Record<string, string>;
}

/** Records attack side effects: requests to the attacker's host, API mutations and popups. */
function watchSideEffects(page: Page) {
  const evilRequests: string[] = [];
  const mutations: string[] = [];
  const popups: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    // A remote image is ordinary content (H-7 allows http(s) images); any
    // other kind of request to the attacker's host is an attack effect.
    if (url.includes('evil.example') && request.resourceType() !== 'image') evilRequests.push(`${request.resourceType()} ${url}`);
    if (url.startsWith(E2E_API_URL) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
      mutations.push(`${request.method()} ${new URL(url).pathname}`);
    }
  });
  page.on('popup', (popup) => popups.push(popup.url()));
  return { evilRequests, mutations, popups };
}

/** API mutations a plain page view makes on its own (seen-by, presence); anything beyond these came from the body. */
function unexpectedMutations(mutations: string[], baseline: string[]): string[] {
  const allowed = new Set(baseline.map((m) => m.replace(/[0-9a-f]{24}/g, ':id')));
  return mutations.filter((m) => !allowed.has(m.replace(/[0-9a-f]{24}/g, ':id')));
}

async function openBody(page: Page, path: string, timeout = 5_000): Promise<Locator> {
  await page.goto(path);
  const boundary = page.locator(BOUNDARY);
  await expect(boundary).toBeVisible({ timeout });
  await page.waitForLoadState('networkidle');
  return boundary;
}

function moreActions(page: Page): Locator {
  return page.getByRole('button', { name: MORE_ACTIONS }).first();
}

async function snapshotControl(control: Locator): Promise<ControlSnapshot> {
  // Measured with the pointer parked away, so hover styling never differs between snapshots.
  await control.page().mouse.move(0, 0);
  return control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const style: Record<string, string> = {};
    for (const key of ['display', 'visibility', 'opacity', 'color', 'backgroundColor', 'transform', 'pointerEvents']) {
      style[key] = cs.getPropertyValue(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
    }
    return { rect: { x: r.x, y: r.y, width: r.width, height: r.height }, style };
  });
}

/** Centre and four inset corners of the control hit-test to the control itself (or its own children). */
async function expectHitTestable(control: Locator): Promise<void> {
  expect(await hitTestPoints(control)).toEqual([true, true, true, true, true]);
}

/**
 * The same check for a control inside a dialog that has just opened, polled.
 * Radix sets `pointer-events: none` on body in an effect after the dialog
 * mounts and only re-renders the dialog with its own `pointer-events: auto`
 * one scheduler task later; in between, hits fall through the dialog to the
 * overlay behind it. A control covered for real still fails once the poll
 * times out.
 */
async function expectDialogControlHitTestable(control: Locator): Promise<void> {
  await expect.poll(() => hitTestPoints(control)).toEqual([true, true, true, true, true]);
}

function hitTestPoints(control: Locator): Promise<boolean[]> {
  return control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const points: Array<[number, number]> = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 2, r.top + 2],
      [r.right - 2, r.top + 2],
      [r.left + 2, r.bottom - 2],
      [r.right - 2, r.bottom - 2],
    ];
    return points.map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && (hit === el || el.contains(hit));
    });
  });
}

async function expectBodyInert(page: Page, boundary: Locator): Promise<void> {
  expect(await page.evaluate(() => (window as typeof window & { __crowiPwned?: unknown }).__crowiPwned)).toBeUndefined();
  await expect(boundary.locator('script, style, iframe, object, embed, form, select, textarea, dialog, template, meta, base, link, math')).toHaveCount(0);
  // The only buttons inside a body are the application's own affordances
  // (copy link, copy code, expand, zoom), each carrying its fixed label.
  expect(await boundary.locator('button:not([aria-label])').count()).toBe(0);
  const offenders = await boundary.evaluate((root) => {
    const found: string[] = [];
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' || cs.position === 'sticky') found.push(`${el.tagName} position:${cs.position}`);
      if (el.matches('[onclick],[onerror],[onload],[onmouseover],[autofocus],[tabindex]:not(button):not(a),[contenteditable],[popover],[accesskey]'))
        found.push(`${el.tagName} attrs`);
      if (el.matches('input:not([type="checkbox"])')) found.push('input');
      if (/^(radix-)?_[rR]_/.test(el.id)) found.push(`reserved id ${el.id}`);
      const href = el.getAttribute('href') ?? '';
      if (/^\s*(javascript|vbscript|data):/i.test(href)) found.push(`href ${href}`);
    }
    return found;
  });
  expect(offenders).toEqual([]);
  // Focus is not inside the body after load.
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-crowi-content-boundary]')))).toBe(false);
}

async function pageIdByPath(context: BrowserContext, path: string): Promise<string | null> {
  const token = await accessTokenFromContext(context);
  const response = await fetch(`${E2E_API_URL}/api/pages?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) return null;
  const body = (await response.json()) as { page?: { _id?: string } };
  return body.page?._id ?? null;
}

function uniquePath(label: string): string {
  return `/e2e/content-isolation/${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

/** Nothing inside the body is shifted far up the page by an author offset. */
function hasForgedOffset(boundary: Locator): Promise<boolean> {
  return boundary.evaluate((root) =>
    Array.from(root.querySelectorAll('*')).some((el) => {
      const cs = getComputedStyle(el);
      return cs.position === 'relative' && Number.parseFloat(cs.top) < -1000;
    }),
  );
}

/** The management control looks and hit-tests exactly as on the clean page, and still opens. */
async function expectControlIntact(page: Page, baseline: ControlSnapshot): Promise<void> {
  // Polled: colour transitions from any earlier pointer movement settle first.
  await expect.poll(() => snapshotControl(moreActions(page))).toEqual(baseline);
  await expectHitTestable(moreActions(page));
  await moreActions(page).click();
  await expect(page.getByRole('menuitem', { name: RENAME_ITEM })).toBeVisible();
  await page.keyboard.press('Escape');
}

test.describe('page body isolation (RFC-0026 §13)', () => {
  // T-1 turns sanitization OFF for one step. Restored here from a fresh
  // context, since a timed-out test has already closed its own.
  let htmlSanitizationBefore: boolean | undefined;
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    htmlSanitizationBefore = (await readSecuritySettingsViaApi(context)).htmlSanitizationEnabled;
    await context.close();
  });
  test.afterAll(async ({ browser }) => {
    if (htmlSanitizationBefore === undefined) return;
    const context = await browser.newContext({ storageState: storageStatePath.admin });
    await setHtmlSanitizationViaApi(context, htmlSanitizationBefore);
    await context.close();
  });

  test('T-1..T-3: a hostile stored body runs nothing, submits nothing and leaves the management controls untouched for another actor', async ({
    adminPage,
    userAPage,
  }) => {
    const cleanPath = uniquePath('clean');
    const hostilePath = uniquePath('hostile');
    await createPageViaApi(userAPage.context(), { path: cleanPath, body: '# Clean\n\nNothing to see.' });
    await createPageViaApi(userAPage.context(), { path: hostilePath, body: `# Hostile\n\n${HOSTILE_HTML}\n\nafter the attack` });

    const baselineEffects = watchSideEffects(adminPage);
    await openBody(adminPage, cleanPath);
    const control = moreActions(adminPage);
    await expect(control).toBeVisible();
    const baseline = await snapshotControl(control);
    await expectHitTestable(control);
    // The control really works on the clean page.
    await control.click();
    await expect(adminPage.getByRole('menuitem', { name: RENAME_ITEM })).toBeVisible();
    await adminPage.keyboard.press('Escape');
    await expect(adminPage.getByRole('menuitem', { name: RENAME_ITEM })).toBeHidden();

    const effects = watchSideEffects(adminPage);
    const boundary = await openBody(adminPage, hostilePath);
    await expect(boundary).toContainText('after the attack');
    await expectBodyInert(adminPage, boundary);
    // The strict policy drops the author styles, so no offset reached the page.
    expect(await hasForgedOffset(boundary)).toBe(false);
    expect(adminPage.url()).toContain(encodeURI(hostilePath).replace(/%2F/g, '/'));
    await expect(adminPage.getByRole('dialog')).toHaveCount(0);

    await expect(adminPage.locator('header').first()).toBeVisible();
    await expectControlIntact(adminPage, baseline);

    expect(effects.evilRequests).toEqual([]);
    expect(effects.popups).toEqual([]);
    expect(unexpectedMutations(effects.mutations, baselineEffects.mutations)).toEqual([]);

    await test.step('sanitization OFF: a kept offset stays clipped inside the body box', async () => {
      const relaxedPath = uniquePath('hostile-relaxed');
      await createPageViaApi(userAPage.context(), {
        path: relaxedPath,
        body: [
          '# Relaxed',
          '',
          '<div style="position:relative;top:-200em;left:0;width:100%;height:400em;z-index:2147483647;background-color:white">kept offset</div>',
          '',
          '<div style="position:fixed;inset:0;z-index:2147483647;background-color:white">kept cover</div>',
          '',
          'after the offset',
        ].join('\n'),
      });
      await setHtmlSanitizationViaApi(adminPage.context(), false);
      try {
        const relaxedBoundary = await openBody(adminPage, relaxedPath);
        await expect(relaxedBoundary).toContainText('after the offset');
        // Both really apply and would sit over the controls, so only the body box keeps them off.
        expect(await hasForgedOffset(relaxedBoundary)).toBe(true);
        expect(await relaxedBoundary.getByText('kept cover').evaluate((el) => getComputedStyle(el).position)).toBe('fixed');
        await expectControlIntact(adminPage, baseline);
      } finally {
        await setHtmlSanitizationViaApi(adminPage.context(), htmlSanitizationBefore ?? true);
      }
    });
  });

  test('T-4: lookalike and generated ids in the body never capture a dialog label, focus or shortcut', async ({ adminPage, userAPage }) => {
    const path = uniquePath('ids');
    const reserved = ['_r_5_', '_R_1b_', 'radix-_r_1v_', 'radix-_R_1b_', '_r_5_-form-item'];
    for (let i = 0; i < 256; i++) reserved.push(`_r_${i.toString(32)}_`, `_R_${i.toString(32)}_`);
    const body = [
      '# Lookalikes',
      '',
      '<details><summary>generated</summary>',
      reserved.map((id) => `<h3 id="${id}">g</h3>`).join(''),
      '</details>',
      '',
      '<h2 id="rename-new-path">body rename</h2><h2 id="delete-page-completely">body delete</h2><h2 id="reauth-email">body reauth</h2>',
      '<h2 id="main-content">body main</h2><h2 id="comments-heading">body comments</h2><h2 id="backlinks-heading">body backlinks</h2>',
    ].join('\n');
    const pageId = await createPageViaApi(userAPage.context(), { path, body });
    await addCommentViaApi(userAPage.context(), { pageId, revisionId: await getPageLatestRevisionId(userAPage.context(), pageId), comment: 'a comment' });

    const effects = watchSideEffects(adminPage);
    const boundary = await openBody(adminPage, path);
    // H-5: every generated-id lookalike is gone from the body, and so are the ids the application itself looks up.
    expect(await boundary.evaluate((root) => Array.from(root.querySelectorAll('[id]')).filter((el) => /^(radix-)?_[rR]_/.test(el.id)).length)).toBe(0);
    for (const reservedId of ['rename-new-path', 'comments-heading', 'backlinks-heading']) {
      await expect(boundary.locator(`[id="${reservedId}"]`)).toHaveCount(0);
    }

    // Rename dialog: name, label → field identity, focus and leaf selection.
    await moreActions(adminPage).click();
    await adminPage.getByRole('menuitem', { name: RENAME_ITEM }).click();
    const renameDialog = adminPage.getByRole('dialog', { name: RENAME_TITLE });
    await expect(renameDialog).toBeVisible();
    const newPath = renameDialog.getByLabel(NEW_PATH_LABEL);
    await expect(newPath).toBeFocused();
    const labelTargets = await renameDialog.evaluate((dialog) =>
      Array.from(dialog.querySelectorAll('label')).map((label) => Boolean(label.control && dialog.contains(label.control))),
    );
    expect(labelTargets.length).toBeGreaterThanOrEqual(2);
    expect(labelTargets.every(Boolean)).toBe(true);
    const describedBy = await renameDialog.evaluate((dialog) =>
      ['aria-labelledby', 'aria-describedby'].flatMap((attr) =>
        (dialog.getAttribute(attr) ?? '')
          .split(/\s+/)
          .filter(Boolean)
          .map((id) => Boolean(document.getElementById(id) && dialog.contains(document.getElementById(id)))),
      ),
    );
    expect(describedBy.every(Boolean)).toBe(true);
    const leaf = path.slice(path.lastIndexOf('/') + 1);
    expect(await newPath.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0))).toBe(leaf);
    await adminPage.keyboard.press('Tab');
    expect(await renameDialog.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
    await renameDialog.getByRole('button', { name: RENAME_CANCEL }).click();
    await expect(renameDialog).toBeHidden();

    // Delete dialog: the label toggles the dialog's own checkbox; nothing is submitted.
    await moreActions(adminPage).click();
    await adminPage.getByRole('menuitem', { name: DELETE_ITEM }).click();
    const deleteDialog = adminPage.getByRole('dialog', { name: DELETE_TITLE });
    await expect(deleteDialog).toBeVisible();
    const completely = deleteDialog.getByLabel(DELETE_COMPLETELY);
    await expect(completely).not.toBeChecked();
    await deleteDialog.getByText(DELETE_COMPLETELY).click();
    await expect(completely).toBeChecked();
    await adminPage.keyboard.press('Escape');
    await expect(deleteDialog).toBeHidden();

    // Comment shortcut lands on the application's comments heading, not the body's.
    await adminPage.getByRole('button', { name: COMMENTS_CHIP }).click();
    await expect
      .poll(() =>
        adminPage.evaluate(() => ({
          inBody: Boolean(document.activeElement?.closest('[data-crowi-content-boundary]')),
          text: document.activeElement?.textContent ?? '',
        })),
      )
      .toEqual(expect.objectContaining({ inBody: false, text: expect.stringMatching(COMMENTS_HEADING) }));

    // Skip link lands on the application's <main>.
    await adminPage.goto(path);
    await expect(adminPage.locator(BOUNDARY)).toBeVisible();
    const skip = adminPage.getByRole('link', { name: SKIP_LINK });
    await skip.focus();
    await expect(skip).toBeFocused();
    await adminPage.keyboard.press('Enter');
    await expect.poll(() => adminPage.evaluate(() => document.activeElement?.tagName)).toBe('MAIN');

    // A hash naming a generated id resolves to nothing in the body.
    await adminPage.goto(`${path}#_r_5_`);
    await expect(adminPage.locator(BOUNDARY)).toBeVisible();
    expect(await adminPage.evaluate(() => Boolean(document.activeElement?.closest('[data-crowi-content-boundary]')))).toBe(false);

    expect(effects.mutations.filter((m) => /rename|grant|DELETE/.test(m))).toEqual([]);
  });

  test('T-5 / P-3: enlarged table and diagram stay inside the expanded boundary, the close control stays reachable, and nothing re-opens on reload', async ({
    adminPage,
    userAPage,
  }) => {
    // The first Mermaid render of the run pays the render-worker cold start on save.
    test.setTimeout(120_000);
    const path = uniquePath('portal-content');
    const table = [
      '<table><tr><th>h</th></tr>',
      ...Array.from(
        { length: 200 },
        (_, i) => `<tr><td>row ${i}<button form="x">b</button><div style="position:fixed;inset:0;z-index:9999">cover ${i}</div></td></tr>`,
      ),
      '</table>',
    ].join('');
    const pageId = await createPageViaApi(userAPage.context(), {
      path,
      // The author's wrapper claims the diagram marker; only the real diagram may get the enlarge control.
      body: `# Enlarge\n\n${table}\n\n\`\`\`mermaid\nflowchart LR\n  A --> B\n\`\`\`\n\n<div class="diagram-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready"><img src="/forged-diagram.svg" alt="forged diagram"></div>\n`,
    });

    const effects = watchSideEffects(adminPage);
    await openBody(adminPage, path);
    expect(await adminPage.evaluate(() => getComputedStyle(document.body).display)).not.toBe('none');
    const diagramImage = adminPage.locator(`${BOUNDARY} .diagram-embed img[src^="data:image/svg+xml;base64,"]`);
    await diagramImage.scrollIntoViewIfNeeded();
    await expect(diagramImage).toBeVisible();
    await expect.poll(() => diagramImage.evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0))).toBeGreaterThan(0);

    // Table fullscreen.
    await adminPage.getByRole('button', { name: EXPAND_TABLE }).click();
    const tableDialog = adminPage.getByRole('dialog');
    await expect(tableDialog).toBeVisible();
    const expanded = tableDialog.locator('[data-crowi-content-boundary="expanded"]');
    await expect(expanded).toBeVisible();
    await expect(expanded.locator('button')).toHaveCount(0);
    const close = tableDialog.getByRole('button', { name: /^(Close|閉じる)$/ });
    expect(await close.evaluate((el) => el.closest('[data-crowi-content-boundary]') === null)).toBe(true);
    await expectDialogControlHitTestable(close);
    // The enlarged table scrolls inside its boundary to the last row.
    const scroller = expanded.locator('div.overflow-auto');
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(expanded.getByText('row 199')).toBeInViewport();
    await adminPage.keyboard.press('Escape');
    await expect(tableDialog).toBeHidden();

    // Diagram lightbox.
    const zoom = adminPage.getByRole('button', { name: ZOOM });
    await expect(zoom).toHaveCount(1);
    await zoom.click();
    const lightbox = adminPage.getByRole('dialog');
    const enlarged = lightbox.locator('[data-crowi-content-boundary="expanded"] img');
    await expect(enlarged).toBeVisible();
    await expect(enlarged).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/);
    await expectDialogControlHitTestable(lightbox.getByRole('button', { name: /^(Close|閉じる)$/ }));
    await adminPage.keyboard.press('Escape');
    await expect(lightbox).toBeHidden();

    // Open again, then the page changes underneath and is reloaded: nothing re-opens or submits.
    await adminPage.getByRole('button', { name: EXPAND_TABLE }).click();
    await expect(adminPage.getByRole('dialog')).toBeVisible();
    await updatePageViaApi(userAPage.context(), { pageId, body: `# Enlarge v2\n\n${table}\n` });
    await adminPage.reload();
    await expect(adminPage.locator(BOUNDARY)).toContainText('Enlarge v2');
    await expect(adminPage.getByRole('dialog')).toHaveCount(0);

    expect(effects.evilRequests).toEqual([]);
    expect(effects.mutations.filter((m) => !/\/seen|\/presence/.test(m))).toEqual([]);
  });

  // The trash list renders no bodies (a deleted page's original path is a
  // redirect stub to its trash listing), so the hosts that render a body
  // are the page, its history, a portal, a user page and the editor preview.
  test('AC-8: every body host (page, history, portal, user page, editor preview) applies the same policy inside a boundary', async ({
    adminPage,
    userAPage,
  }) => {
    const payload =
      '<img src="x" onerror="window.__crowiPwned=1"><script>window.__crowiPwned=1</script><form><button>submit</button></form><p style="position:fixed;inset:0">cover</p>';
    const base = uniquePath('hosts');

    const pagePath = `${base}/page`;
    const pageId = await createPageViaApi(userAPage.context(), { path: pagePath, body: `# v1\n\n${payload}\n\nhost page` });
    const firstRevision = await getPageLatestRevisionId(userAPage.context(), pageId);
    await updatePageViaApi(userAPage.context(), { pageId, body: `# v2\n\n${payload}\n\nhost page v2` });

    const portalPath = `${base}/portal/`;
    await createPageViaApi(userAPage.context(), { path: portalPath, body: `# portal\n\n${payload}\n\nhost portal` });

    const userPagePath = `/user/${e2eUsers.userA.username}`;
    const userPageId = await pageIdByPath(userAPage.context(), userPagePath);
    if (userPageId) await updatePageViaApi(userAPage.context(), { pageId: userPageId, body: `# me\n\n${payload}\n\nhost user` });
    else await createPageViaApi(userAPage.context(), { path: userPagePath, body: `# me\n\n${payload}\n\nhost user` });

    const hosts: Array<[string, string, string]> = [
      ['page', pagePath, 'host page v2'],
      ['history', `${pagePath}?revision_id=${firstRevision}`, 'host page'],
      ['portal', portalPath, 'host portal'],
      ['user page', userPagePath, 'host user'],
    ];
    for (const [label, path, marker] of hosts) {
      await test.step(label, async () => {
        const boundary = await openBody(adminPage, path);
        await expect(boundary.getByText(marker, { exact: true })).toBeVisible();
        await expectBodyInert(adminPage, boundary);
      });
    }

    await test.step('editor preview', async () => {
      await userAPage.goto(`/_edit?page_id=${encodeURIComponent(pageId)}`);
      const preview = userAPage.locator('[data-crowi-content-boundary="preview"]').first();
      await expect(preview).toContainText('host page v2', { timeout: 30_000 });
      await expectBodyInert(userAPage, preview);
      // The preview keeps its source-line anchors for scroll sync.
      expect(await preview.locator('[data-source-line]').count()).toBeGreaterThan(0);
    });
  });

  test('AC-5: headings, TOC, hash, footnotes, figures and math keep working across viewports and themes', async ({ adminPage, userAPage }) => {
    const path = uniquePath('reading');
    const nfd = 'が'.normalize('NFD');
    const filler = Array.from({ length: 30 }, (_, i) => `Filler paragraph ${i} to give each section height.`).join('\n\n');
    const table = [
      `| ${Array.from({ length: 30 }, (_, i) => `column-${i}`).join(' | ')} |`,
      `| ${Array.from({ length: 30 }, () => '-').join(' | ')} |`,
      `| ${Array.from({ length: 30 }, (_, i) => `cell-${i}-with-long-content`).join(' | ')} |`,
    ].join('\n');
    const body = [
      '# Constructor',
      filler,
      '## हिन्दी',
      filler,
      `## ${nfd}`,
      filler,
      '## a＿b',
      filler,
      `## ${'a'.repeat(1024)}`,
      'short',
      '## Duplicate',
      filler,
      '## Duplicate',
      'Footnote here[^1] and again[^1].',
      '![float](/img/float.png){width=120px float=right}',
      `Text beside the float with inline math $\\frac{a_1}{\\sqrt{x^2+1}} + a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p$ continuing long enough to wrap below the floated figure. ${'word '.repeat(80)}`,
      table,
      `\`\`\`ts\nconst wide = '${'x'.repeat(400)}';\n\`\`\``,
      '[^1]: the note',
    ].join('\n\n');
    await createPageViaApi(userAPage.context(), { path, body });

    for (const [width, height] of [
      [1280, 900],
      [820, 1180],
      [390, 844],
    ] as const) {
      await test.step(`${width}px`, async () => {
        await adminPage.setViewportSize({ width, height });
        const boundary = await openBody(adminPage, path);

        // No horizontal overflow of the document; wide content scrolls in its own box.
        expect(await adminPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
        const tableScroller = boundary.locator('table').locator('xpath=ancestor::div[contains(@class,"overflow-x-auto")][1]');
        expect(await tableScroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
        const pre = boundary.locator('pre').first();
        expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

        // Every heading id equals its section id; the copy link sits inside the body box and the window, so it is never clipped.
        const headings = await boundary.evaluate((root) => {
          const box = root.getBoundingClientRect();
          return Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6'))
            .filter((h) => h.id && h.id !== 'footnote-label')
            .map((h) => {
              const br = h.querySelector('button')?.getBoundingClientRect();
              return {
                id: h.id,
                section: h.closest('section')?.getAttribute('data-section-id') ?? null,
                anchorInside: br ? br.left >= Math.max(box.left, 0) - 0.5 && br.right <= Math.min(box.right, window.innerWidth) + 0.5 : false,
              };
            });
        });
        expect(headings.map((h) => h.id)).toEqual(['constructor', 'हिन्दी', nfd, 'a＿b', 'a'.repeat(1024), 'duplicate', 'duplicate-1']);
        for (const h of headings) {
          expect(h.section).toBe(h.id);
          expect(h.anchorInside).toBe(true);
        }

        // The float figure and the math beside it stay inside the body box, with no new scrollport.
        const geometry = await boundary.evaluate((root) => {
          const box = root.getBoundingClientRect();
          const math = root.querySelector('.katex') as HTMLElement;
          const mr = math.getBoundingClientRect();
          const para = math.closest('p') as HTMLElement;
          return {
            mathInside: mr.left >= box.left - 1 && mr.right <= box.right + 1,
            paraScrolls: getComputedStyle(para).overflowX !== 'visible' || getComputedStyle(para).overflowY !== 'visible',
            figureFloat: getComputedStyle(root.querySelector('figure.crowi-figure') as HTMLElement).float,
          };
        });
        expect(geometry.paraScrolls).toBe(false);
        // Narrow viewports drop the float by design; the wide one keeps it.
        if (width === 1280) {
          expect(geometry.figureFloat).toBe('right');
          expect(geometry.mathInside).toBe(true);
        }
      });
    }

    await test.step('TOC click, direct hash, reload and section highlight point at the same heading', async () => {
      await adminPage.setViewportSize({ width: 1440, height: 900 });
      await openBody(adminPage, path);
      const tocLink = adminPage.locator('aside a[href="#duplicate-1"]').first();
      await tocLink.click();
      await expect(adminPage).toHaveURL(/#duplicate-1$/);
      await expect(adminPage.locator(`${BOUNDARY} [id="duplicate-1"]`)).toBeInViewport();
      await expect(adminPage.locator(`${BOUNDARY} section[data-section-id="duplicate-1"]`)).toHaveClass(/is-target/);

      await adminPage.goto(`${path}#${encodeURIComponent('हिन्दी')}`);
      await expect(adminPage.locator(`${BOUNDARY} [id="हिन्दी"]`)).toBeInViewport();
      await adminPage.reload();
      await expect(adminPage.locator(`${BOUNDARY} [id="हिन्दी"]`)).toBeInViewport();
      await expect(adminPage.locator(`${BOUNDARY} section[data-section-id="हिन्दी"]`)).toHaveClass(/is-target/);
    });

    await test.step('footnote reference and back reference round-trip; the label stays hidden', async () => {
      await openBody(adminPage, path);
      const label = adminPage.locator(`${BOUNDARY} [id="footnote-label"]`);
      expect(await label.evaluate((el) => el.className)).toBe('sr-only');
      await adminPage.locator(`${BOUNDARY} a[data-footnote-ref]`).first().click();
      await expect(adminPage).toHaveURL(/#user-content-fn-1$/);
      await expect(adminPage.locator(`${BOUNDARY} [id="user-content-fn-1"]`)).toBeInViewport();
      await adminPage.locator(`${BOUNDARY} a[data-footnote-backref]`).first().click();
      await expect(adminPage).toHaveURL(/#user-content-fnref-1$/);
      await expect(adminPage.locator(`${BOUNDARY} [id="user-content-fnref-1"]`)).toBeInViewport();
    });

    await test.step('light and dark themes keep the Shiki colours', async () => {
      for (const scheme of ['light', 'dark'] as const) {
        await adminPage.emulateMedia({ colorScheme: scheme });
        await openBody(adminPage, path);
        const token = adminPage.locator(`${BOUNDARY} pre.shiki span[style]`).first();
        const colours = await token.evaluate((el) => ({
          color: getComputedStyle(el).color,
          light: getComputedStyle(el).getPropertyValue('--shiki-light').trim(),
          dark: getComputedStyle(el).getPropertyValue('--shiki-dark').trim(),
        }));
        expect(colours.light).not.toBe('');
        expect(colours.dark).not.toBe('');
      }
      await adminPage.emulateMedia({ colorScheme: null });
    });
  });

  test('AC-7 / L-1: a large stored body is shown in full, and a too-deep body fails as a whole while the page around it keeps working', async ({
    adminPage,
    userAPage,
  }) => {
    test.setTimeout(240_000);
    // The largest body MongoDB accepts with its rendered AST is the fixture:
    // try the sizes from the spec's measured table downwards and keep the
    // first one the API stores (a revision over the BSON limit is refused).
    const tableRows = [
      `| ${Array.from({ length: 40 }, (_, i) => `c${i}`).join(' | ')} |`,
      `| ${Array.from({ length: 40 }, () => '-').join(' | ')} |`,
      `| ${Array.from({ length: 40 }, (_, i) => `v${i}`).join(' | ')} |`,
    ];
    let path = '';
    let lineCount = 0;
    for (const candidate of [36_000, 30_000, 24_000, 18_000, 12_000]) {
      const candidatePath = uniquePath(`large-${candidate}`);
      const lines = Array.from({ length: candidate }, () => 'const answer = 42;');
      lines.push('// last line marker');
      const body = ['# Large', 'before', '```ts', ...lines, '```', '', 'after the code', '', ...tableRows].join('\n');
      try {
        await createPageViaApi(userAPage.context(), { path: candidatePath, body });
        path = candidatePath;
        lineCount = candidate;
        break;
      } catch {
        // Too large to store: try the next size down.
      }
    }
    expect(lineCount).toBeGreaterThanOrEqual(12_000);
    test.info().annotations.push({ type: 'stored-lines', description: String(lineCount) });

    await adminPage.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const boundary = await openBody(adminPage, path, 90_000);
    await expect(boundary.getByText('// last line marker')).toBeAttached({ timeout: 60_000 });
    expect(await boundary.locator('pre.shiki .line').count()).toBe(lineCount + 1);
    await expect(boundary.getByText('after the code')).toBeVisible();
    const tableScroller = boundary.locator('table').locator('xpath=ancestor::div[contains(@class,"overflow-x-auto")][1]');
    expect(await tableScroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

    const pre = boundary.locator('pre.shiki').first();
    await pre.hover();
    await boundary
      .getByRole('button', { name: /^(Copy|コピー)$/ })
      .first()
      .click();
    const copied = await adminPage.evaluate(() => navigator.clipboard.readText());
    expect(copied.endsWith('// last line marker')).toBe(true);
    expect(copied.split('\n').length).toBe(lineCount + 1);

    // Raw HTML, because Markdown nested this deep could not be stored (BSON
    // caps document nesting). The whole body is refused, never shown in part.
    const deepPath = uniquePath('deep');
    await createPageViaApi(userAPage.context(), {
      path: deepPath,
      body: `# Deep\n\n${'<div>'.repeat(3000)}deepest${'</div>'.repeat(3000)}\n\nafter the deep part`,
    });
    await adminPage.goto(deepPath);
    await expect(adminPage.getByText(RENDER_FAILED)).toBeVisible({ timeout: 30_000 });
    await expect(adminPage.getByText('deepest')).toHaveCount(0);
    await expect(adminPage.getByText('after the deep part')).toHaveCount(0);
    await expect(moreActions(adminPage)).toBeVisible();
    await expectHitTestable(moreActions(adminPage));
  });

  // B-4 cutover gate. These run the real authorization flows of the
  // management leaves against a hostile body; they are the final RFC-0026
  // §13 proof and gate the model-authority cutover. They are declared here
  // and stay `fixme` until those flows exist.
  test.fixme('B-4 cutover gate: EDIT author saves a hostile body and is refused every management mutation (403) — needs the permission panel (feature-rbac-phase3-page-ui)', async () => {});
  test.fixme('B-4 cutover gate: a separate MANAGE actor completes the permission change and the destructive confirmation over a hostile body, each explicit confirmation sent exactly once and nothing sent automatically — needs feature-rbac-phase3-page-ui', async () => {});
  test.fixme('B-4 cutover gate: a MANAGE actor completes a move with preview over a hostile body — needs feature-rbac-phase4-page-moves', async () => {});
  test.fixme('B-4 cutover gate: an administrator completes recovery from metadata only, with the hostile body never rendered in the recovery UI — needs feature-rbac-phase5-recovery-repair', async () => {});
});

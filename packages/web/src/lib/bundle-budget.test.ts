// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adminOnlyMessages, CSS_BASELINE_BYTES, checkBundleBudget, JS_BASELINE_BYTES, signInMessage } from '../../scripts/bundle-budget.mjs';

const JS_BASELINE = { '/login': 1000, '/_edit': 2000 };
const CSS_BASELINE = 100;
const SIGN_IN_JS = 'b="ログイン"';

const dirs: string[] = [];

function makeNextDir({ stats, css = [60, 40], loginJs = SIGN_IN_JS }: { stats?: string | object; css?: number[]; loginJs?: string }) {
  const nextDir = mkdtempSync(path.join(tmpdir(), 'bundle-budget-'));
  dirs.push(nextDir);
  if (stats !== undefined) {
    mkdirSync(path.join(nextDir, 'diagnostics'));
    writeFileSync(path.join(nextDir, 'diagnostics/route-bundle-stats.json'), typeof stats === 'string' ? stats : JSON.stringify(stats));
  }
  const chunks = path.join(nextDir, 'static/chunks');
  mkdirSync(chunks, { recursive: true });
  writeFileSync(path.join(chunks, 'login.js'), loginJs);
  css.forEach((size, i) => writeFileSync(path.join(chunks, `${i}.css`), 'a'.repeat(size)));
  return nextDir;
}

const routes = (login: number, edit: number) => [
  { route: '/login', firstLoadUncompressedJsBytes: login, firstLoadChunkPaths: ['.next/static/chunks/login.js'] },
  { route: '/_edit', firstLoadUncompressedJsBytes: edit, firstLoadChunkPaths: [] },
];

const check = (nextDir: string) =>
  checkBundleBudget({ nextDir, jsBaseline: JS_BASELINE, cssBaseline: CSS_BASELINE, adminOnlyTexts: ['行を追加', 'Admin only'], signInText: 'ログイン' });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('checkBundleBudget', () => {
  it('passes at the 5% limit and reports every size', () => {
    const result = check(makeNextDir({ stats: routes(1050, 1500), css: [60, 45] }));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.lines).toHaveLength(3);
  });

  it('fails a route past its limit, naming the route and how much it grew', () => {
    const result = check(makeNextDir({ stats: routes(1000, 2200) }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('/_edit');
    expect(result.errors[0]).toContain('+0.2KB');
  });

  it('fails when the CSS is past its limit', () => {
    const result = check(makeNextDir({ stats: routes(1000, 2000), css: [60, 46] }));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('CSS');
  });

  it('fails with the reason when the stats file is missing', () => {
    const result = check(makeNextDir({}));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/route-bundle-stats\.json not found/);
  });

  it('fails with the reason when the stats file is unreadable or reshaped', () => {
    expect(check(makeNextDir({ stats: '{' })).errors[0]).toMatch(/not valid JSON/);
    expect(check(makeNextDir({ stats: { routes: [] } })).errors[0]).toMatch(/not an array/);
    const noSize = check(makeNextDir({ stats: [{ route: '/login' }, ...routes(1000, 2000).slice(1)] }));
    expect(noSize.errors[0]).toMatch(/\/login .*no numeric firstLoadUncompressedJsBytes/);
  });

  it('fails when a budgeted route is missing from the stats', () => {
    const result = check(makeNextDir({ stats: routes(1000, 2000).slice(0, 1) }));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/Route \/_edit is missing/);
  });

  it('fails when the build emitted no CSS', () => {
    const result = check(makeNextDir({ stats: routes(1000, 2000), css: [] }));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/No CSS files/);
  });

  it.each([
    'a="Admin only"',
    'a="行を追加"',
    'a="\\u884c\\u3092\\u8ffd\\u52a0"',
    'a="\\u884C\\u3092\\u8FFD\\u52A0"',
  ])('fails when the sign-in screen downloads an admin-only message (%s)', (adminJs) => {
    const result = check(makeNextDir({ stats: routes(1000, 2000), loginJs: `${SIGN_IN_JS};${adminJs}` }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('admin-only message');
  });

  it('fails when the chunks of the sign-in screen cannot be read', () => {
    const [login, edit] = routes(1000, 2000);
    const gone = check(makeNextDir({ stats: [{ ...login, firstLoadChunkPaths: ['.next/static/chunks/gone.js'] }, edit] }));
    expect(gone.errors[0]).toMatch(/gone\.js .*does not exist/);
    const none = check(makeNextDir({ stats: [{ ...login, firstLoadChunkPaths: [] }, edit] }));
    expect(none.errors[0]).toMatch(/lists no firstLoadChunkPaths/);
  });

  it('fails when the listed chunks do not contain a message of the sign-in screen itself', () => {
    const result = check(makeNextDir({ stats: routes(1000, 2000), loginJs: 'b="nothing"' }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/do not contain its own message/);
  });

  it('takes the messages it looks for from the message files', () => {
    const messages = (locale: string) => JSON.parse(readFileSync(path.join(process.cwd(), `messages/${locale}.json`), 'utf8'));
    expect(adminOnlyMessages()).toEqual([messages('ja')['admin.access.add_binding'], messages('en')['admin.access.root_heading']]);
    expect(signInMessage()).toBe(messages('ja')['auth.login.forgot_link']);
  });

  it('budgets the login, page view and editor screens and the CSS', () => {
    expect(Object.keys(JS_BASELINE_BYTES).sort()).toEqual(['/[[...slug]]', '/_edit', '/login']);
    for (const bytes of Object.values(JS_BASELINE_BYTES)) expect(bytes).toBeGreaterThan(0);
    expect(CSS_BASELINE_BYTES).toBeGreaterThan(0);
  });
});

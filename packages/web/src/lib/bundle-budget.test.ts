// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBundleBudget, CSS_BASELINE_BYTES, JS_BASELINE_BYTES } from '../../scripts/bundle-budget.mjs';

const JS_BASELINE = { '/login': 1000, '/_edit': 2000 };
const CSS_BASELINE = 100;

const dirs: string[] = [];

function makeNextDir({ stats, css = [60, 40] }: { stats?: string | object; css?: number[] }) {
  const nextDir = mkdtempSync(path.join(tmpdir(), 'bundle-budget-'));
  dirs.push(nextDir);
  if (stats !== undefined) {
    mkdirSync(path.join(nextDir, 'diagnostics'));
    writeFileSync(path.join(nextDir, 'diagnostics/route-bundle-stats.json'), typeof stats === 'string' ? stats : JSON.stringify(stats));
  }
  const chunks = path.join(nextDir, 'static/chunks');
  mkdirSync(chunks, { recursive: true });
  css.forEach((size, i) => writeFileSync(path.join(chunks, `${i}.css`), 'a'.repeat(size)));
  return nextDir;
}

const routes = (login: number, edit: number) => [
  { route: '/login', firstLoadUncompressedJsBytes: login, firstLoadChunkPaths: [] },
  { route: '/_edit', firstLoadUncompressedJsBytes: edit, firstLoadChunkPaths: [] },
];

const check = (nextDir: string) => checkBundleBudget({ nextDir, jsBaseline: JS_BASELINE, cssBaseline: CSS_BASELINE });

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

  it('budgets the login, page view and editor screens and the CSS', () => {
    expect(Object.keys(JS_BASELINE_BYTES).sort()).toEqual(['/[[...slug]]', '/_edit', '/login']);
    for (const bytes of Object.values(JS_BASELINE_BYTES)) expect(bytes).toBeGreaterThan(0);
    expect(CSS_BASELINE_BYTES).toBeGreaterThan(0);
  });
});

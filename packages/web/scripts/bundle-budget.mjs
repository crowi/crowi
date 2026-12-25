// Fails the production build when the JavaScript a screen loads first, or the
// CSS every screen loads, grows past its budget. Nothing else watches these
// sizes, so a dependency that drags in a large module would otherwise ship
// unnoticed.
//
// The JavaScript sizes come from `.next/diagnostics/route-bundle-stats.json`,
// an internal Next.js output. A missing or reshaped file fails the check with
// the reason instead of passing silently, so a Next upgrade that renames it is
// noticed here.
//
// Each limit is its baseline plus 5%. When a change legitimately moves a size,
// update the baseline below in the same commit and say why.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const BUDGET_TOLERANCE = 1.05;

/** Uncompressed first-load JavaScript bytes per route, measured on a production build. */
export const JS_BASELINE_BYTES = {
  '/login': 1_390_619,
  '/[[...slug]]': 2_424_989,
  '/_edit': 2_921_941,
};

/** Uncompressed bytes of all CSS files the build emits (every screen loads them). */
export const CSS_BASELINE_BYTES = 223_642;

const STATS_FILE = 'diagnostics/route-bundle-stats.json';

/** @param {number} bytes */
const kb = (bytes) => `${(bytes / 1024).toFixed(1)}KB`;

/** @param {number} baseline */
const limitOf = (baseline) => Math.ceil(baseline * BUDGET_TOLERANCE);

/**
 * @param {string} dir
 * @returns {number[]}
 */
function cssFileSizes(dir) {
  /** @type {number[]} */
  const sizes = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sizes.push(...cssFileSizes(full));
    else if (entry.name.endsWith('.css')) sizes.push(statSync(full).size);
  }
  return sizes;
}

/**
 * @param {{ nextDir: string, jsBaseline?: Record<string, number>, cssBaseline?: number }} options
 * @returns {{ ok: boolean, errors: string[], lines: string[] }}
 */
export function checkBundleBudget({ nextDir, jsBaseline = JS_BASELINE_BYTES, cssBaseline = CSS_BASELINE_BYTES }) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const lines = [];

  /** @param {string} name @param {number} actual @param {number} baseline */
  const compare = (name, actual, baseline) => {
    const limit = limitOf(baseline);
    const delta = actual - baseline;
    const line = `${name}: ${kb(actual)} (baseline ${kb(baseline)}, limit ${kb(limit)}, ${delta >= 0 ? '+' : ''}${kb(delta)})`;
    lines.push(line);
    if (actual > limit) errors.push(`${name} is over budget by ${kb(actual - limit)}: ${line}`);
  };

  const statsPath = path.join(nextDir, STATS_FILE);
  if (!existsSync(statsPath)) {
    errors.push(`${statsPath} not found: the route sizes cannot be checked. Next.js may have renamed or dropped this internal output.`);
  } else {
    /** @type {unknown} */
    let stats;
    try {
      stats = JSON.parse(readFileSync(statsPath, 'utf8'));
    } catch (error) {
      errors.push(`${statsPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (stats !== undefined && !Array.isArray(stats)) {
      errors.push(`${statsPath} is not an array of routes: Next.js may have changed its shape.`);
    } else if (Array.isArray(stats)) {
      for (const [route, baseline] of Object.entries(jsBaseline)) {
        const entry = stats.find((item) => item && typeof item === 'object' && item.route === route);
        if (!entry) {
          errors.push(`Route ${route} is missing from ${statsPath}: it was renamed or removed, so update the budget.`);
          continue;
        }
        if (typeof entry.firstLoadUncompressedJsBytes !== 'number') {
          errors.push(`Route ${route} in ${statsPath} has no numeric firstLoadUncompressedJsBytes: Next.js may have changed its shape.`);
          continue;
        }
        compare(`First-load JS of ${route}`, entry.firstLoadUncompressedJsBytes, baseline);
      }
    }
  }

  const staticDir = path.join(nextDir, 'static');
  const cssSizes = existsSync(staticDir) ? cssFileSizes(staticDir) : [];
  if (cssSizes.length === 0) {
    errors.push(`No CSS files under ${staticDir}: the CSS size cannot be checked.`);
  } else {
    compare('CSS of every screen', cssSizes.reduce((sum, size) => sum + size, 0), cssBaseline);
  }

  return { ok: errors.length === 0, errors, lines };
}

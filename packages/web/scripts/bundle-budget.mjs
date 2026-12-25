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
// It also fails when a message only admin screens show reaches the sign-in
// screen. That happens when per-screen message loading stops working, which the
// size limits alone would notice late.
//
// Each limit is its baseline plus 5%. When a change legitimately moves a size,
// update the baseline below in the same commit and say why.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const BUDGET_TOLERANCE = 1.05;

/** Uncompressed first-load JavaScript bytes per route, measured on a production build. */
export const JS_BASELINE_BYTES = {
  '/login': 711_680,
  '/[[...slug]]': 1_765_171,
  '/_edit': 2_344_858,
};

/** Uncompressed bytes of all CSS files the build emits (every screen loads them). */
export const CSS_BASELINE_BYTES = 222_296;

const MESSAGES_DIR = new URL('../messages/', import.meta.url);

/**
 * Reads a message from the message files, so that rewording one does not blind the check.
 * @param {string} locale
 * @param {string} key
 * @returns {string}
 */
function messageText(locale, key) {
  const text = JSON.parse(readFileSync(new URL(`${locale}.json`, MESSAGES_DIR), 'utf8'))[key];
  if (typeof text !== 'string') throw new Error(`Message ${key} is missing from ${locale}.json: pick another message for the check.`);
  return text;
}

/** One admin-only message per locale. */
export const adminOnlyMessages = () => [messageText('ja', 'admin.access.add_binding'), messageText('en', 'admin.access.root_heading')];

/** A message the sign-in screen shows. Not finding it means the check reads the wrong files or misses how strings are written. */
export const signInMessage = () => messageText('ja', 'auth.login.forgot_link');

/** How a bundler may write a string: as is, or with non-ASCII characters escaped. */
const spellings = (/** @type {string} */ text) => [
  text,
  text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
  text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}`),
];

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
 * @param {{ nextDir: string, jsBaseline?: Record<string, number>, cssBaseline?: number, adminOnlyTexts?: string[], signInText?: string }} options
 * @returns {{ ok: boolean, errors: string[], lines: string[] }}
 */
export function checkBundleBudget({
  nextDir,
  jsBaseline = JS_BASELINE_BYTES,
  cssBaseline = CSS_BASELINE_BYTES,
  adminOnlyTexts = adminOnlyMessages(),
  signInText = signInMessage(),
}) {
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

  /** @param {any[]} stats */
  const checkSignInTexts = (stats) => {
    const chunkPaths = stats.find((item) => item && typeof item === 'object' && item.route === '/login')?.firstLoadChunkPaths;
    if (!Array.isArray(chunkPaths) || chunkPaths.length === 0) {
      errors.push(`Route /login in the route stats lists no firstLoadChunkPaths: its messages cannot be checked.`);
      return;
    }
    // Paths are relative to the package and start with the dist directory's name.
    const files = chunkPaths.map((chunk) => path.join(nextDir, String(chunk).replace(/^.*?(?=static\/)/, '')));
    const missing = files.find((file) => !existsSync(file));
    if (missing) {
      errors.push(`${missing} is listed for /login but does not exist: its messages cannot be checked.`);
      return;
    }
    const code = files.map((file) => readFileSync(file, 'utf8')).join('\n');
    const contains = (/** @type {string} */ text) => spellings(text).some((spelling) => code.includes(spelling));
    if (!contains(signInText)) {
      errors.push(`The chunks listed for /login do not contain its own message "${signInText}": its messages cannot be checked.`);
    }
    for (const text of adminOnlyTexts) {
      if (contains(text)) {
        errors.push(`The sign-in screen downloads the admin-only message "${text}": messages are no longer loaded per screen.`);
      }
    }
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
      checkSignInTexts(stats);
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

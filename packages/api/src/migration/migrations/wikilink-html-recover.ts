import { STATUS_PUBLISHED, type PageModel } from 'src/models/page';
import type { MigrationContext } from '../types';
import { defineMigration } from '../types';
import { rewriteOutsideCode, splitCodeSegments } from './code-mask';
import { STOP, forEachPublishedCurrentRevision } from './published-current-revision';
import { resolveActingUserId } from '../helpers';

/**
 * `wikilink-html-recover` (preflight layer) — undo the `wikilink-format`
 * close-tag misfire.
 *
 * Before `font` / `center` / `marquee` / `blink` / `applet` were added to
 * `KNOWN_HTML_ELEMENTS`, `wikilink-format` mistook the deprecated HTML close
 * tags `</font>` etc. for v1 angle-bracket wikilinks and rewrote them to
 * `[[/font]]` (§A). `wikilink-format` is recorded as applied and never
 * re-runs, and the corrupted `[[/font]]` form no longer matches its detection
 * regex, so it does not self-heal. This migration walks every published page
 * and reverts the corrupted form `[[/<x>]]` back to the close tag `</x>` when:
 *
 *   - `x` is a single path segment (no `/` inside), AND
 *   - `x` has no `|alias` segment, AND
 *   - `x` is one of the FIVE deprecated tags the misfire could have produced.
 *
 * Scope is the 5 tags, NOT every known HTML element: those 5 were the ONLY
 * names absent from `KNOWN_HTML_ELEMENTS` when `wikilink-format` ran, so they
 * are the only `</x>` that could ever have been mis-rewritten to `[[/x]]`.
 * `section` / `div` / `br` / `img` / etc. were always known and never rewritten,
 * so a `[[/section]]` in real data is a GENUINE wikilink and must be preserved.
 *
 * Genuine wikilinks are otherwise preserved too: `[[/foo/bar]]` (multi-segment),
 * `[[/font|alias]]` (aliased), `[[/Font]]` (uppercase → case-sensitive page
 * name), and `[[/wiki-page]]` (non-recoverable name) are all left untouched.
 *
 * ── Inherent ambiguity ───────────────────────────────────────────────
 * `[[/font]]` could be a corrupted `</font>` OR a genuine wikilink to a real
 * page literally at `/font`. They are indistinguishable from the text alone.
 * We resolve this conservatively: a `[[/<x>]]` whose `/<x>` matches a **live
 * content page** (published, not a redirect stub) is NOT reverted — it is
 * reported by `detect` so an operator can decide manually. The revert therefore
 * only touches occurrences that have no same-named live page to be mistaken for.
 * Pages literally named after a deprecated tag (`/font`, `/center`, …) are very
 * rare, but an absent-page `[[/font]]` is still reverted — see the docs Caution.
 * ─────────────────────────────────────────────────────────────────────
 *
 * Like `wikilink-format`, every body rewrite routes through
 * `ctx.rewritePageBody` (the `updatePage`-equivalent path) so `yjsState` /
 * `yjsCheckpointAt` are nulled and an active editor's stale `Y.Doc` cannot
 * silently revert the recovery (RFC-0008 §4.3.1).
 *
 * Idempotent: once reverted, `</x>` no longer matches this migration's
 * detection regex (it scans for `[[/...]]`, not `</...>`), and a re-run of
 * `wikilink-format` leaves `</x>` alone because `x` is now in
 * `KNOWN_HTML_ELEMENTS`.
 */

/**
 * The five deprecated/obsolete presentational tags absent from
 * `KNOWN_HTML_ELEMENTS` when `wikilink-format` first ran — the ONLY close tags
 * the misfire could have rewritten to `[[/x]]`. Recovery is scoped to exactly
 * these so a genuine single-segment wikilink to any other element-named page
 * (`[[/section]]`, `[[/div]]`, `[[/br]]`) is never destroyed.
 */
export const RECOVERABLE_DEPRECATED_TAGS: ReadonlySet<string> = new Set(['font', 'center', 'marquee', 'blink', 'applet']);

/**
 * Matches a corrupted-wikilink candidate `[[/<segment>]]` with a single
 * path segment and no alias. The capture group grabs the bare segment
 * (`font` in `[[/font]]`). The `[^[\]|/]+` class excludes `[`, `]`, `|`, and
 * `/`, so multi-segment (`[[/foo/bar]]`) and aliased (`[[/font|x]]`) forms
 * never match here — only `shouldRecoverSegment` then filters by tag name.
 */
export const WIKILINK_HTML_CANDIDATE_REGEX = /\[\[\/([^[\]|/]+)\]\]/g;

/**
 * True iff `[[/<segment>]]` should be reverted to `</segment>`: the segment is
 * a lowercase-ASCII identifier that is one of the FIVE deprecated tags the
 * misfire could have produced. Uppercase (`/Font`), non-deprecated element
 * names (`/section`, `/div`), and non-HTML names (`/wiki`) are genuine
 * wikilinks and are left alone.
 */
export function shouldRecoverSegment(segment: string): boolean {
  if (!/^[a-z][a-z0-9]*$/.test(segment)) return false;
  return RECOVERABLE_DEPRECATED_TAGS.has(segment);
}

/** A single corrupted occurrence located in a body. */
export interface RecoverableOccurrence {
  /** The full raw match, e.g. `[[/font]]`. */
  raw: string;
  /** The deprecated HTML tag name, e.g. `font`. */
  element: string;
}

/**
 * Single-pass scan: locate every recoverable `[[/<deprecated-tag>]]` occurrence
 * in `body`. Pure — no rewrite is applied here (the rewrite happens in
 * `rewriteBody` after same-name page collisions have been resolved
 * per-occurrence).
 */
export function detectRecoverable(body: string): RecoverableOccurrence[] {
  const occurrences: RecoverableOccurrence[] = [];
  WIKILINK_HTML_CANDIDATE_REGEX.lastIndex = 0;
  let match = WIKILINK_HTML_CANDIDATE_REGEX.exec(body);
  while (match !== null) {
    const segment = match[1];
    if (shouldRecoverSegment(segment)) {
      occurrences.push({ raw: match[0], element: segment });
    }
    match = WIKILINK_HTML_CANDIDATE_REGEX.exec(body);
  }
  return occurrences;
}

/**
 * `detectRecoverable` restricted to the non-code segments of `body`: a
 * `[[/font]]` written as a code example (inside a fence or inline span) is NOT
 * reported, so it never reaches the collision probe / pending verdict and is
 * never reverted to `</font>`. This is the detect-side counterpart of routing
 * the rewrite through `rewriteOutsideCode`; `rewrite` and `detect` are
 * asymmetric (an async per-element collision probe sits between them), so they
 * cannot share one `fn` — `detect` materialises occurrences here instead.
 *
 * `detectRecoverable` resets `lastIndex` at entry, so calling it once per
 * non-code segment is safe (no cross-segment state). AD-1 (a stray backtick
 * straddling `[[/font]]` so the token is absorbed into an inline-code span) is
 * documented in the spec — an accepted false-negative.
 */
export function detectRecoverableOutsideCode(body: string): RecoverableOccurrence[] {
  return splitCodeSegments(body)
    .filter((s) => !s.code)
    .flatMap((s) => detectRecoverable(s.text));
}

/**
 * Rewrite `body`, reverting `[[/<x>]]` → `</x>` for every recoverable element.
 * Elements in `skip` (those that collide with a live same-named page) are left
 * untouched. Returns the input by reference when nothing changed so callers can
 * cheap-skip.
 *
 * Code regions (fenced blocks + inline spans) are excluded via the shared
 * `rewriteOutsideCode` primitive: a `[[/font]]` written as a code example is
 * left byte-identical (never reverted) so a migration-doc example cannot be
 * corrupted. The detect side mirrors this via `detectRecoverableOutsideCode`.
 */
export function rewriteBody(body: string, skip: ReadonlySet<string>): string {
  return rewriteOutsideCode(body, (text) =>
    text.replace(WIKILINK_HTML_CANDIDATE_REGEX, (whole, segment: string) => {
      if (!shouldRecoverSegment(segment)) return whole;
      if (skip.has(segment)) return whole;
      return `</${segment}>`;
    }),
  );
}

interface PageWork {
  pageId: string;
  /** The revision the new body was derived from. */
  sourceRevisionId: string;
  newBody: string;
}

/**
 * A skipped (collision) occurrence: the deprecated tag that was left as
 * `[[/<element>]]` because a live same-named page exists, plus the page that
 * holds the corrupted markup so an operator can open it from the report.
 */
export interface CollisionRecord {
  /** The deprecated tag name left untouched, e.g. `font`. */
  element: string;
  /** `_id` of the page whose body still carries `[[/<element>]]`. */
  pageId: string;
  /** Path of that holding page (from the current revision), if available. */
  pagePath?: string;
}

interface ScanResult {
  /** Pages with at least one revertible occurrence (after collision filtering). */
  work: PageWork[];
  /** Total revertible occurrences across all `work` pages. */
  revertibleOccurrences: number;
  /** Element names skipped because a live same-named page exists. */
  collidingElements: Set<string>;
  /**
   * Per-(element, holding page) collision records. One entry per page that
   * still carries a `[[/<element>]]` left untouched because `/<element>` is a
   * live page — so the operator knows WHICH page to open, not just the tag.
   */
  collisions: CollisionRecord[];
}

/**
 * A memoised live-content `/<element>` existence probe. The probe restricts to
 * a **published, non-redirect** page so a leftover redirect stub (deleting
 * `/font` leaves a published `redirect /trash/font` at `/font`) does NOT shadow
 * a genuinely corrupted `[[/font]]`. `{ redirectTo: null }` matches both a
 * missing field and an explicit null. `Page.exists` results are cached per
 * element so a widely-used corrupted tag costs one probe across the whole walk.
 *
 * The status filter mirrors the walk itself (`forEachPublishedCurrentRevision`
 * + `Page.isPublished`): `status: published` OR legacy `status: null`. As a
 * PREFLIGHT run against a raw v1 DB (before any v2 boot writes `status`),
 * a genuine `/font` page still carries `status: null`; matching only
 * `STATUS_PUBLISHED` would miss it and let a real collision's `[[/font]]` be
 * destroyed. The looser `$or` keeps the collision-skip firing in that window.
 */
function makePageExistsProbe(Page: PageModel): (element: string) => Promise<boolean> {
  const cache = new Map<string, boolean>();
  return async (element) => {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;
    const exists = Boolean(await Page.exists({ path: `/${element}`, redirectTo: null, $or: [{ status: STATUS_PUBLISHED }, { status: null }] }));
    cache.set(element, exists);
    return exists;
  };
}

/**
 * Walk every published page's current revision body, detect corrupted
 * `[[/<deprecated-tag>]]` occurrences, and for each candidate element check
 * whether a live same-named page (`/<element>`) exists. Colliding elements are
 * reported (not reverted); the rest are staged for rewrite.
 */
async function scan(ctx: MigrationContext): Promise<ScanResult> {
  const Page = ctx.crowi.model('Page');
  const pageExists = makePageExistsProbe(Page);

  const work: PageWork[] = [];
  const collidingElements = new Set<string>();
  const collisions: CollisionRecord[] = [];
  let revertibleOccurrences = 0;

  await forEachPublishedCurrentRevision(ctx, { projection: 'body path' }, async ({ revision, pageId, revisionId }) => {
    const body = (revision as { body?: unknown }).body;
    if (typeof body !== 'string' || !body.includes('[[/')) return;
    const pagePath = typeof (revision as { path?: unknown }).path === 'string' ? (revision as { path: string }).path : undefined;

    const occurrences = detectRecoverableOutsideCode(body);
    if (occurrences.length === 0) return;

    // Partition this page's elements into collide-skip vs revertible. Each
    // colliding element is recorded once per holding page so the report can
    // name the page(s) an operator has to resolve by hand (a page may hold
    // several colliding tags — dedupe within this page).
    const skip = new Set<string>();
    let pageReverted = 0;
    for (const occ of occurrences) {
      if (await pageExists(occ.element)) {
        if (!skip.has(occ.element)) collisions.push({ element: occ.element, pageId, pagePath });
        skip.add(occ.element);
        collidingElements.add(occ.element);
      } else {
        pageReverted += 1;
      }
    }
    if (pageReverted === 0) return;

    const newBody = rewriteBody(body, skip);
    work.push({ pageId, sourceRevisionId: revisionId, newBody });
    revertibleOccurrences += pageReverted;
  });

  return { work, revertibleOccurrences, collidingElements, collisions };
}

/**
 * Render collision records into an operator-actionable string that names the
 * holding page(s) per element, e.g.
 * `/font (in /docs/setup, /guide); /center (in /notes)`. The element→pages
 * mapping is preserved so the operator knows exactly which pages to open from
 * the `migrate plan` output / boot warn log. Elements are sorted; per-element
 * pages prefer the page path, falling back to the page id when the revision
 * carried no path.
 */
export function formatCollisions(collisions: readonly CollisionRecord[]): string {
  const byElement = new Map<string, string[]>();
  for (const c of collisions) {
    const label = c.pagePath ?? c.pageId;
    const list = byElement.get(c.element);
    if (list) {
      if (!list.includes(label)) list.push(label);
    } else {
      byElement.set(c.element, [label]);
    }
  }
  return [...byElement.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([element, pages]) => `/${element} (in ${pages.join(', ')})`)
    .join('; ');
}

export const wikilinkHtmlRecover = defineMigration({
  id: 'wikilink-html-recover',
  fromVersion: '2.1',
  toVersion: '2.1',
  layer: 'preflight',
  // HTML close-tag repair only; no index impact. `isPending` walks the live
  // corpus → re-triggers on new content. Cosmetic (see `severity`).
  severity: 'cosmetic',
  // `fromVersion: '2.1'` already sequences this after `wikilink-format`
  // (`fromVersion: '1.x'`) — the registry orders by `fromVersion` FIRST
  // (registry.ts compareMigrations), so the misfire's source is registered
  // before this recovery regardless of `order`. No other `2.1` migration
  // exists today, so `order` is cosmetic here.
  order: 100,
  description: 'Recover deprecated HTML close tags (</font> etc.) corrupted to wikilinks by the wikilink-format misfire',

  /**
   * Pending iff at least one published page's current revision body still
   * carries a revertible `[[/<deprecated-tag>]]` whose element has no live
   * same-named page. There is no index on `revision.body`, so this walks
   * published pages (projecting `body`) and short-circuits at the first
   * revertible occurrence.
   *
   * Colliding occurrences (`[[/font]]` with a live `/font` page) do NOT count
   * as pending: this migration will never revert them, so reporting pending
   * for them would block boot forever under preflight + `block`.
   */
  isPending: async (ctx) => {
    const Page = ctx.crowi.model('Page');
    const pageExists = makePageExistsProbe(Page);
    let pending = false;
    await forEachPublishedCurrentRevision(ctx, { projection: 'body' }, async ({ revision }) => {
      const body = (revision as { body?: unknown }).body;
      if (typeof body !== 'string' || !body.includes('[[/')) return;
      for (const occ of detectRecoverableOutsideCode(body)) {
        if (!(await pageExists(occ.element))) {
          pending = true;
          return STOP;
        }
      }
    });
    return pending;
  },

  /**
   * Full scan for `plan`: report how many pages / occurrences would be
   * reverted plus, separately, the deprecated-tag names that were left alone
   * because a live same-named page exists (the operator must resolve those
   * by hand). Not called at boot.
   */
  detect: async (ctx) => {
    const { work, revertibleOccurrences, collidingElements, collisions } = await scan(ctx);
    const colliding = [...collidingElements].sort();
    const collisionNote = colliding.length > 0 ? `; ${colliding.length} element(s) skipped due to same-named pages: ${formatCollisions(collisions)}` : '';
    return {
      summary: `${work.length} page(s) hold ${revertibleOccurrences} recoverable HTML close tag(s)${collisionNote}`,
      counts: {
        pages: work.length,
        occurrences: revertibleOccurrences,
        collisions: colliding.length,
      },
    };
  },

  stages: [
    {
      name: 'recover-html-close-tags',
      fn: async (ctx) => {
        if (ctx.dryRun) {
          const { work, revertibleOccurrences, collidingElements } = await scan(ctx);
          return {
            name: 'recover-html-close-tags',
            transformed: 0,
            stats: { wouldRevert: work.length, occurrences: revertibleOccurrences, collisions: collidingElements.size },
          };
        }

        const actingUserId = await resolveActingUserId(ctx, 'wikilink-html-recover');
        const { work, collidingElements, collisions } = await scan(ctx);
        ctx.progress.setTotal(work.length);

        let reverted = 0;
        for (const page of work) {
          await ctx.rewritePageBody(page.pageId, page.newBody, { userId: actingUserId, sourceRevisionId: page.sourceRevisionId });
          reverted += 1;
          ctx.progress.increment();
        }

        if (reverted > 0) {
          ctx.logger.info(`wikilink-html-recover: reverted HTML close tags on ${reverted} page(s) via the updatePage path (yjsState invalidated)`);
        }
        if (collidingElements.size > 0) {
          ctx.logger.warn(
            `wikilink-html-recover: left ${collidingElements.size} element(s) untouched because a same-named page exists: ${formatCollisions(
              collisions,
            )} — open these pages and resolve them manually`,
          );
        }
        return { name: 'recover-html-close-tags', transformed: reverted, stats: { collisions: collidingElements.size } };
      },
    },
  ],
});

/**
 * Emoji shortcode transform — core Markdown feature
 * (feature-renderer-plugin-boundary Phase 3).
 *
 * Replaces `:smile:` and other known shortcodes with Unicode emoji via
 * `remark-emoji`. No I/O, no cache. Code blocks (` ``` `) and inline
 * code (`` ` ``) are intentionally skipped — remark-emoji's default
 * walker stays in phrasing text content.
 *
 * Unknown shortcodes (`:not-emoji:`) are passed through verbatim, so
 * an author who writes `:typo:` won't see surprise corruption.
 *
 * Moved verbatim from the previous standalone emoji renderer plugin
 * (deleted from the workspace in Phase 4 — see spec §4/§5): emoji is
 * no longer a registry-registered plugin transform, it is a
 * hard-coded `pipeline.ts` `.use()` call inserted directly between
 * `remarkBreaks` and the registry's external transform loop.
 * `remark-emoji` is ESM-only (depends on unified@^11); its resolution
 * lives in `PipelineEsmDeps` / `createPipelineEsmDepsLoader()`
 * (`../pipeline.ts`) alongside the pipeline's other ESM-only deps, so
 * it is cached per-`Renderer`-instance instead of by a module-level
 * singleton in this file (feature-renderer-core-util-dedup — a
 * module-level cache here would reintroduce the exact anti-pattern
 * `createPipelineEsmDepsLoader`'s own doc comment warns against: a
 * cache shared across Crowi instances breaks under jest, where each
 * test file boots a fresh `Crowi`).
 */

export { makeEmojiUnifiedPlugin, type RemarkEmojiFn } from '@crowi/import-contract';

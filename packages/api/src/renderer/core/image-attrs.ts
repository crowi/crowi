import { applyImageAttrs } from '@crowi/import-contract';
import type { UnifiedTransformPlugin } from './headings';

export type { ImageFigureNode } from '@crowi/import-contract';

/**
 * Core renderer transform — RFC-0015 image display attributes.
 *
 * Detects a Pandoc-style `{width= height= align= float=}` attribute
 * block immediately following a Markdown image (`![alt](url){...}`),
 * allow-list-validates the four supported keys, and emits the
 * re-validated values as `data-crowi-image-*` properties.
 *
 * Two outcomes depending on the **standalone predicate** (RFC §6.3 —
 * decided by trailing text / other inline siblings, NOT by which
 * attributes are present):
 *   - **standalone** (the image is the paragraph's only meaningful
 *     content once the attribute block is consumed): the containing
 *     `paragraph` is replaced with a synthesized `crowiFigure` node
 *     carrying the `crowi-figure` marker class + `align`/`float`
 *     `data-*` (width/height stay on the inner `image` node — layer
 *     split, RFC §6.3/§6.4).
 *   - **inline** (trailing text or another inline sibling remains):
 *     the `image` node is kept in place with only `width`/`height`
 *     applied; `align`/`float` are discarded entirely (RFC §6.4 —
 *     block placement / text-wrap has no coherent inline meaning).
 *
 * Security note: this transform only decides what gets emitted from
 * **Markdown-authored** `{...}` blocks. The `data-crowi-image-*` names
 * it emits are NOT a trust boundary by themselves — the web renderer
 * re-validates every `data-crowi-image-*` value it encounters
 * (including ones forged via raw HTML) through the same value-based
 * rules before deriving any style/class (RFC §6.3/§9). See
 * `packages/web/src/components/editor/image-display.ts`.
 *
 * Registration: inserted directly after `makeRemarkHeadings` and
 * before `remarkWikiLinks` in `buildCorePlugins` (`core/index.ts`) so
 * the `{...}` text is still intact (wikilinks/mentions split text
 * nodes on their own patterns and would otherwise interleave with —
 * or accidentally match inside — an attribute block).
 */

/**
 * `remarkImageAttrs` doesn't need the shared `metadata` bag (nothing to
 * aggregate across the document — contrast `remarkCodeBlockLanguages`),
 * but keeps the standard `UnifiedTransformPlugin` factory shape so it
 * slots into `buildCorePlugins` identically to every other core
 * transform.
 */
export const remarkImageAttrs: UnifiedTransformPlugin = (_metadata) => (tree) => applyImageAttrs(tree);

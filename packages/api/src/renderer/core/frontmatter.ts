import { applyFrontmatter } from '@crowi/import-contract';
import type { Root } from 'mdast';
import type { UnifiedTransformPlugin } from './headings';

/**
 * Core renderer transform — feature-renderer-frontmatter §D-3/§D-4.
 *
 * `remark-frontmatter` (a parser extension applied in `pipeline.ts`,
 * §D-2) turns a document-leading `---` block into a single `yaml` mdast
 * node instead of a `thematicBreak` + paragraph. This transform is the
 * first core plugin (`core/index.ts`) — before any other transform can
 * see the tree — and replaces that `yaml` node with either:
 *
 *   - `crowiFrontmatter` (§D-5): the raw text scanned into an ordered
 *     `{key, value}[]` list, when at least one entry was found and every
 *     limit is satisfied.
 *   - `code` (`lang: 'yaml'`, §D-4): the raw text preserved verbatim,
 *     when the block is over any limit or nothing scannable was found.
 *     Content is never dropped or truncated — a limit violation only
 *     ever changes HOW the block is displayed, never loses its bytes.
 *   - removed entirely, when the raw text is empty (`---` immediately
 *     followed by `---`) — nothing to display.
 *
 * Deliberately NOT a YAML parser (§D-1): this is a line-oriented scan
 * for "what's on the left, what's on the right", so there is no anchor/
 * alias expansion surface (YAML bomb) to worry about, no matter how the
 * frontmatter block is shaped.
 *
 * A document-MID `---` is unaffected by any of this — `remark-frontmatter`
 * itself only recognises frontmatter at the very start of the document
 * (line 1), so a later `---` still parses as an ordinary `thematicBreak`
 * and never reaches this transform as a `yaml` node.
 */

/**
 * Runs FIRST in `buildCorePlugins` so no later transform — including
 * `remarkBreaks` — ever sees a `yaml` node.
 */
export const makeFrontmatterPlugin: UnifiedTransformPlugin = (_metadata) => (tree: Root) => applyFrontmatter(tree);

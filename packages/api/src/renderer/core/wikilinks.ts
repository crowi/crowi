import { applyWikiLinks } from '@crowi/import-contract';
import type { UnifiedTransformPlugin } from './headings';

/**
 * Core renderer transform — detect `[[…]]` inside text nodes, replace
 * them with link nodes (so downstream renderers see proper links),
 * and push canonical entries into `metadata.wikiLinks`.
 *
 * Supported shapes:
 *   - `[[/path/to/page]]`     → link to `/path/to/page`, display same
 *   - `[[./page]]` / `[[../page]]` → relative URL (`./page`), which the page
 *     view and `Backlink` resolve against the page holding the link
 *   - `[[target|Display]]`    → link to `target`, display `Display`
 *   - `[[/page#section]]`     → link to `/page#section`, display same
 *
 * Anything else — a bare `[[name]]` (reserved for wiki-wide name lookup),
 * `javascript:`, `http(s)://` — gets a `#` href and
 * `data.hProperties.className = 'wikilink-broken'` so the web renderer can
 * dim it.
 *
 * The walker only descends into text nodes; code blocks and inline
 * code (`code`, `inlineCode`) are skipped, matching the spec.
 */

export const remarkWikiLinks: UnifiedTransformPlugin = (metadata) => (tree) => applyWikiLinks(tree, metadata);

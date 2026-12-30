import { applyNormalizeHtmlBreaks } from '@crowi/import-contract';
import type { Root } from 'mdast';
import type { UnifiedTransformPlugin } from './headings';

/**
 * feature-renderer-break-normalization — normalises phrasing-content
 * `html("<br>")` nodes (what `remark-parse` leaves an attribute-less
 * `<br>` as) into canonical mdast `break` nodes, so non-web clients that
 * treat `html` as opaque content (RFC-0023 §4.1) stop showing a visible
 * placeholder for a line break whose meaning is fully known. `break` is
 * an existing v1 wire type (`packages/api-contract/src/schemas/
 * rendered-ast.ts`) — this transform produces no new node shape and
 * needs no contract change.
 *
 * D-1: this is the ONLY normalisation point (parse-after / persist-
 * before). v1 projection and clients never re-interpret `html` as a
 * break themselves — that would either duplicate the same meaning in
 * two stored shapes or push HTML interpretation onto every client,
 * eroding RFC-0023's "HTML is opaque" boundary.
 */

/**
 * Registered LAST in `buildCorePlugins`, right before `remarkBreaks`.
 * `core/index.ts` owns the plugin order and states why each neighbour sits
 * where it does.
 */
export const remarkNormalizeHtmlBreaks: UnifiedTransformPlugin = (_metadata) => (tree: Root) => applyNormalizeHtmlBreaks(tree);

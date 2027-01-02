import { applyRawSpaceLinks } from '@crowi/import-contract';
import type { UnifiedTransformPlugin } from './headings';

/**
 * Core renderer transform (feature-page-link-space-paths Phase 2) —
 * recovers `[label](/absolute path with spaces)` into a proper mdast
 * `link` node. CommonMark's standard (non-angle-bracket) link
 * destination grammar rejects a raw, unescaped ASCII space, so
 * `remark-parse` leaves this shape as literal `text` instead of a
 * `link` node (see `pipeline.test.ts`'s Phase 1 "does NOT parse a
 * raw-space destination" pin). This transform is a deliberate,
 * narrow **CommonMark deviation** — not a parser fix — that turns an
 * author's likely-unintentional literal text back into a clickable
 * internal link. Full rationale:
 * `.feature-state/specs/feature-page-link-space-paths.md` §"設計の主な
 * 判断"/Phase 2.
 *
 * The grammar and the accept/reject rules (image `!`, no space, `"`, `\` escape)
 * are defined once in `@crowi/api-contract`'s `util/page-path.ts`, shared with
 * the editor's highlighting.
 *
 * Every recovered link's verbatim `url` (destination) is pushed onto
 * `metadata.rawSpaceLinks` (feature-backlink-raw-space-metadata) — the
 * exact same "core transform pushes into the run's `PipelineMetadata`
 * bag" shape `wikilinks.ts`'s `remarkWikiLinks` uses for
 * `metadata.wikiLinks`. That bag is persisted verbatim onto
 * `revision.meta` (`renderer/revision-meta.ts`'s `metadataToRevisionMeta`).
 * `Backlink.createBySavedPage` (`packages/api/src/models/backlink.ts`)
 * reads `savedPage.revision.meta.rawSpaceLinks` directly — deliberately
 * NOT a new `linkDetector` regex pattern, which would match raw-space
 * tokens inside code fences too (this transform never descends into
 * `code`/`inlineCode`, so those never contribute a `rawSpaceLinks` entry
 * in the first place — see the walker note below). An earlier revision
 * of this transform stamped a `data.rawSpaceRecovered = true` marker on
 * the recovered `link` node instead, and `Backlink.createBySavedPage`
 * found it by walking the whole saved `renderedAst` on every save; the
 * metadata channel above replaces that (see
 * `.feature-state/specs/feature-backlink-raw-space-metadata.md`) — no
 * `data` marker is stamped on the link node anymore.
 *
 */

/**
 * Factory bound to the run's raw `body` (needed for the raw-slice
 * escape check above). Slots into `buildCorePlugins` right after
 * `makeRemarkHeadings` and BEFORE `remarkImageAttrs` — deliberately
 * the first content-rewriting core transform, so it always sees
 * pristine `text` nodes straight from `processor.parse(body)` with
 * accurate `position` offsets (later transforms like `remarkImageAttrs`
 * mutate a text node's `.value` in place without updating its
 * `.position`, which would desync the raw-slice escape check for any
 * transform running after it — see `core/index.ts`'s "Order
 * rationale").
 */
export const makeRawSpaceLinkRecovery =
  (body: string): UnifiedTransformPlugin =>
  (metadata) =>
  (tree) =>
    applyRawSpaceLinks(tree, body, metadata);

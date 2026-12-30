import { applyHeadings } from '@crowi/import-contract';
import type { Root } from 'mdast';
import type { PipelineEsmDeps, PipelineMetadata } from '../pipeline';

/**
 * Core renderer transform — extract a flat TOC from heading nodes and
 * stamp each heading with a stable `data.hProperties.id` matching the
 * anchor id (so SSR HTML downstream can use the same id).
 *
 * `meta.toc[].text` holds the RAW heading text (inline HTML included, as
 * authored) — the stored data is never mutated and the web strips the inline
 * HTML out of the label at DISPLAY time via the SAME `stripKnownHtmlTags`
 * helper (shared from `@crowi/api-contract`). The anchor id, on the other
 * hand, is slugged from the STRIPPED text so the in-page hash stays clean and
 * `hProperties.id === '#' + anchorId` (the web jumps using `anchorId`, never a
 * local slugger). Old pages render fine without any migration: their stored
 * id/href stay mutually consistent, the label is cleaned at display, and a
 * re-save upgrades the hash to the clean slug.
 *
 * github-slugger handles dedup (`-1`, `-2`, …) and CJK preservation; it is
 * called exactly once per heading.
 *
 * The factory takes the ESM deps because `github-slugger` /
 * `mdast-util-to-string` are ESM-only and cannot be statically
 * imported from `packages/api` (CJS). It returns a unified plugin
 * that accepts `metadata` as its option.
 */
export type UnifiedTransformPlugin = (metadata: PipelineMetadata) => (tree: Root) => void;

export const makeRemarkHeadings =
  (deps: Pick<PipelineEsmDeps, 'GithubSlugger' | 'mdastToString'>): UnifiedTransformPlugin =>
  (metadata) =>
  (tree) =>
    applyHeadings(tree, deps, metadata);

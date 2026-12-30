import type { MentionResponse, RevisionMetaShape, TocEntryResponse, WikiLinkResponse } from '@crowi/api-contract';

export interface PipelineMetadataLike {
  toc?: TocEntryResponse[];
  wikiLinks?: WikiLinkResponse[];
  mentions?: MentionResponse[];
  codeBlockLanguages?: string[];
  /** feature-backlink-raw-space-metadata — see `PipelineMetadata.rawSpaceLinks`. */
  rawSpaceLinks?: string[];
  /** See `PipelineMetadata.relativeLinks`. */
  relativeLinks?: string[];
}

/**
 * Persist every sub-field verbatim (including empty arrays). The
 * presence of `wikiLinks` / `mentions` / `codeBlockLanguages` is what
 * `computeRevisionRenderArtifactsAsync` uses to skip the on-the-fly run
 * for revisions written under Phase 2 — collapsing empty arrays to
 * `undefined` would defeat that fast-path on every "no mentions, no
 * embeds" page. `rawSpaceLinks` (feature-backlink-raw-space-metadata)
 * is additive and deliberately NOT part of that fast-path gate (see
 * `pickStoredMeta`/`computeRevisionRenderArtifactsAsync` in
 * `util/page-response.ts`) — revisions written before this field
 * existed still count as "complete" so they don't all get forced
 * through an on-the-fly recompute on next read.
 */
export function metadataToRevisionMeta(metadata: PipelineMetadataLike): RevisionMetaShape {
  return {
    toc: metadata.toc ?? [],
    wikiLinks: metadata.wikiLinks ?? [],
    mentions: metadata.mentions ?? [],
    codeBlockLanguages: metadata.codeBlockLanguages ?? [],
    rawSpaceLinks: metadata.rawSpaceLinks ?? [],
    relativeLinks: metadata.relativeLinks ?? [],
  };
}

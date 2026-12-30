import type Crowi from 'src/crowi';
import type { BacklinkModel } from 'src/models/backlink';

/**
 * RFC-0008 §8.5 — `crowi-admin rebuild backlink`.
 *
 * Recompute every Page's outbound Backlink rows from its current Revision, one source Page at a time, then drop rows whose
 * source Page no longer exists. Derived data: safe to run any time and to re-run after an interruption or a failure.
 * The work itself lives on the Backlink model (`rebuildAllPages`).
 */
export type BacklinkRebuildOptions = Readonly<{
  dryRun: boolean;
  shouldStop?: () => boolean;
  onProgress?: (event: { stage: 'pages' | 'orphans'; pagesScanned: number }) => void;
}>;

export type BacklinkRebuildSummary = {
  pagesScanned: number;
  backlinksWritten: number;
  backlinksExpected: number;
  orphanRows: number;
  interrupted: boolean;
};

export type BacklinkRebuildErrorCode = 'backlink-source-changed' | 'backlink-limit' | 'backlink-read-failed' | 'backlink-write-failed';

/** The message carries the fixed code and the Page id only, never anything read from a document. */
export class BacklinkRebuildError extends Error {
  constructor(
    readonly code: BacklinkRebuildErrorCode,
    readonly pageId: string | null,
  ) {
    super(pageId === null ? code : `${code} (page ${pageId})`);
    this.name = 'BacklinkRebuildError';
  }
}

export async function runBacklinkRebuild(crowi: Crowi, options: BacklinkRebuildOptions): Promise<BacklinkRebuildSummary> {
  return (crowi.model('Backlink') as unknown as BacklinkModel).rebuildAllPages(options);
}

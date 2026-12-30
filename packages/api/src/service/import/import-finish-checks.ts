/**
 * The checks the finishing of an import runs on what it stored: the types of their results, and the choice of the
 * one page the search is checked with. The reads themselves are in the adapter.
 */
import type { RevisionMetaShape } from '@crowi/api-contract';
import { compareUtf8 } from './plan-allocation';
import type { AttachmentPlan, BodyContribution, LinkPlan, PagePlan, TargetId } from './plan-types';

export type ImportCheckCode =
  | 'link-target-missing'
  | 'backlink-mismatch'
  | 'blob-mismatch'
  | 'list-mismatch'
  | 'search-mismatch'
  | 'search-failed'
  | 'search-unavailable'
  | 'check-unavailable';

export type CheckFailed = Readonly<{ kind: 'failed'; code: ImportCheckCode; subjectId: TargetId | null }>;

export type FinishCheckResult =
  | Readonly<{
      kind: 'ok' | 'not-checked';
      reason?: 'search-disabled' | 'no-pages';
      count: number;
      sample?: { pageId: TargetId; readerId: TargetId; nonReaderId: TargetId | null; nonReaderKind: 'active' | 'inactive' | 'absent' };
    }>
  | CheckFailed;

/** A current revision whose stored body and meta were just verified, with what the plan says it links to. */
export type CurrentImportPageEvidence = Readonly<{
  page: Readonly<PagePlan>;
  currentRevisionId: TargetId;
  body: string;
  meta: RevisionMetaShape | undefined;
  links: readonly LinkPlan[];
  fragments: Readonly<BodyContribution>['fragments'];
}>;

export type CurrentPageCheck = Readonly<{ kind: 'ok'; backlinkTargets: readonly TargetId[] }> | CheckFailed;

export type ImportSearchRebuild =
  | Readonly<{ kind: 'ok'; search: 'rebuilt' | 'live-query' | 'not-applicable' }>
  | Readonly<{ kind: 'failed'; code: 'search-failed' | 'search-unavailable' }>;

export type ImportSearchSample = Readonly<{
  pageId: TargetId;
  path: string;
  readerId: TargetId;
  nonReader: { kind: 'active' | 'inactive'; id: TargetId } | { kind: 'absent' };
}>;

export type ImportSearchSelection = Readonly<{ kind: 'sample'; sample: ImportSearchSample }> | Readonly<{ kind: 'no-pages' | 'no-reader' }>;

export interface ImportReadChecks {
  rebuildSearch(): Promise<ImportSearchRebuild>;
  verifyCurrentPage(evidence: CurrentImportPageEvidence): Promise<CurrentPageCheck>;
  verifyBacklinkRows(pageId: TargetId, revisionId: TargetId, targets: readonly TargetId[]): Promise<FinishCheckResult>;
  verifyBlob(entry: Readonly<AttachmentPlan>): Promise<FinishCheckResult>;
  verifyList(actorId: TargetId, expected: ReadonlySet<TargetId>): Promise<FinishCheckResult>;
  verifySearch(selection: ImportSearchSelection): Promise<FinishCheckResult>;
}

/**
 * Prefers a page that an active person can read and another active person cannot. Failing that, the non-reader is an
 * inactive person, and failing that nobody at all.
 */
export function selectImportSearchSample(input: {
  pages: readonly { pageId: TargetId; path: string; readerIds: Pick<ReadonlySet<TargetId>, 'has'> }[];
  activeIds: ReadonlySet<TargetId>;
  inactiveIds: readonly TargetId[];
}): ImportSearchSelection {
  if (input.pages.length === 0) return { kind: 'no-pages' };
  const active = [...input.activeIds].sort(compareUtf8);
  const candidates = input.pages
    .filter((page) => active.some((id) => page.readerIds.has(id)))
    .sort((a, b) => compareUtf8(a.path, b.path) || compareUtf8(a.pageId, b.pageId));
  if (candidates.length === 0) return { kind: 'no-reader' };

  const separating = candidates.find((page) => active.some((id) => !page.readerIds.has(id)));
  const page = separating ?? candidates[0];
  const activeNonReader = active.find((id) => !page.readerIds.has(id));
  const inactiveNonReader = input.inactiveIds.find((id) => !page.readerIds.has(id));
  let nonReader: ImportSearchSample['nonReader'] = { kind: 'absent' };
  if (activeNonReader !== undefined) nonReader = { kind: 'active', id: activeNonReader };
  else if (inactiveNonReader !== undefined) nonReader = { kind: 'inactive', id: inactiveNonReader };
  return {
    kind: 'sample',
    sample: { pageId: page.pageId, path: page.path, readerId: active.find((id) => page.readerIds.has(id)) as TargetId, nonReader },
  };
}

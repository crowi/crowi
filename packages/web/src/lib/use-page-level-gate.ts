'use client';

import { PAGE_PERMISSION_LEVELS, type PageWithRevision } from '@crowi/api-contract';
import { canEditPageBodyInWeb } from './page-editability';
import { useAppInfo } from './use-app-info';
import { useAuth } from './use-auth';
import { usePageAccessSummary } from './use-page-access';

export type PagePermissionLevel = (typeof PAGE_PERMISSION_LEVELS)[number];

export interface PageLevelGate {
  /**
   * Whether the viewer is known to hold less than `required` on the Page. `false` whenever that is not known — legacy
   * authority, an anonymous viewer, or a summary still loading or failed — because the server decides either way and
   * an action must not vanish on a guess.
   */
  denies: (required: PagePermissionLevel) => boolean;
  /** Whether `denies` is answering from a known level, rather than allowing because the level is not known. */
  known: boolean;
}

const rank = (level: PagePermissionLevel): number => PAGE_PERMISSION_LEVELS.indexOf(level);

/** The one place the web decides, from the access summary, which page actions the viewer may take. */
export function usePageLevelGate(pageId: string | null): PageLevelGate {
  const { isAuthenticated } = useAuth();
  const { data: appInfo } = useAppInfo();
  const enabled = isAuthenticated && appInfo?.authorityMode === 'model';
  const { data: summary, isError } = usePageAccessSummary(pageId, { enabled });
  // The query keeps its last data through a disabled state and a failed refetch; neither is a known level now.
  const effective = enabled && !isError && summary?.authorityMode === 'model' ? summary.effectiveLevel : null;
  return { denies: (required) => effective !== null && rank(effective) < rank(required), known: effective !== null };
}

/**
 * Whether to offer the Web editor for a Page's body: its current revision is Markdown (`current`, which a past-revision
 * view fetches separately) and the viewer is not known to be below edit on it. Every edit entry point asks this.
 */
export function useCanEditPageBodyInWeb(pageId: string | null, current: Pick<PageWithRevision, 'revision'> | null | undefined): boolean {
  const gate = usePageLevelGate(pageId);
  return canEditPageBodyInWeb(current) && !gate.denies('edit');
}

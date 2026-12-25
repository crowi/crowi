'use client';

import type { PageAccessSummary, PageWithRevision } from '@crowi/api-contract';
import { PageStatusEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Link2 } from 'lucide-react';
import { PageLinkShareUrl } from '@/components/page-link-share-url';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { buildPageInviteUrl } from '@/lib/build-page-share-url';
import { isLinkOnlyGrant } from '@/lib/page-grant';
import { usePageLinkShareKey } from '@/lib/use-page-link-share';

interface ShowRestrictedShareBannerOptions {
  isStaleRevision: boolean;
  isDraft: boolean;
  /** The authority the server reported; `null` while unknown. */
  authorityMode: 'legacy' | 'model' | null;
  /** The Page's access summary under model authority; `null` while unread, failed, or not asked for. */
  summary: PageAccessSummary | null;
}

/**
 * Whether `PageView` should render `RestrictedShareBanner` for the given page, mirroring who the claim endpoint
 * (`POST /pages/link-access`) would let in. Under legacy authority that is a GRANT_RESTRICTED page; under model
 * authority it is a page whose policy gives anyone with the link at least read, shown to its managers only, as the
 * summary reports — the legacy grant plays no part there. Either way only a published (or status-less), current, non-draft page
 * advertises a share URL, and nothing is shown while the authority or the summary is unknown. `isDeleted` isn't
 * checked here — `PageView`'s deleted branch returns before this ever gets called.
 */
export function shouldShowRestrictedShareBanner(
  page: Pick<PageWithRevision, 'grant' | 'status'>,
  { isStaleRevision, isDraft, authorityMode, summary }: ShowRestrictedShareBannerOptions,
): boolean {
  if (isStaleRevision || isDraft || !(page.status == null || page.status === PageStatusEnum.PUBLISHED)) return false;
  if (authorityMode === 'legacy') return isLinkOnlyGrant(page.grant);
  if (authorityMode === 'model') return summary?.authorityMode === 'model' && summary.canManage && summary.linkClaimantEnabled;
  return false;
}

interface RestrictedShareBannerProps {
  pageId: string;
  /** Which rule put the banner up: the legacy RESTRICTED grant, or a policy that gives the link holder access. */
  variant?: 'legacy' | 'model';
}

/**
 * Standalone, self-contained banner (same shape as `StaleRevisionBanner`)
 * that `PageView` renders to whoever manages a link-shared Page. Tells them
 * honestly what the recipient gets — under legacy authority they become an
 * editor, under model authority they get what the policy gives anyone with
 * the link — and lets them copy the URL with its access key. Nothing is shown
 * until the key is read. No dismiss UI.
 */
export function RestrictedShareBanner({ pageId, variant = 'legacy' }: RestrictedShareBannerProps) {
  const { data: accessKey } = usePageLinkShareKey(pageId);
  if (!accessKey) return null;

  return (
    <Alert>
      <Link2 className="h-4 w-4" />
      <AlertTitle>{variant === 'model' ? m['page.share.policy_banner_title']() : m['page.share.restricted_banner_title']()}</AlertTitle>
      <AlertDescription className="w-full">
        <p>{variant === 'model' ? m['page.share.policy_banner_body']() : m['page.share.restricted_banner_body']()}</p>
        <PageLinkShareUrl url={buildPageInviteUrl(pageId, accessKey)} />
      </AlertDescription>
    </Alert>
  );
}

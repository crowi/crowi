'use client';

import type { PageAccessSummary, PageWithRevision } from '@crowi/api-contract';
import { PageStatusEnum } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { AlertCircle, Check, Copy, Link2 } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { buildPageShareUrl } from '@/lib/build-page-share-url';
import { isLinkOnlyGrant } from '@/lib/page-grant';
import { copyFailureMessage, useCopyFeedback } from '@/lib/use-copy-feedback';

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
 * authority it is a page whose policy gives anyone with the link at least read, as the summary reports — the
 * legacy grant plays no part there. Either way only a published (or status-less), current, non-draft page
 * advertises a share URL, and nothing is shown while the authority or the summary is unknown. `isDeleted` isn't
 * checked here — `PageView`'s deleted branch returns before this ever gets called.
 */
export function shouldShowRestrictedShareBanner(
  page: Pick<PageWithRevision, 'grant' | 'status'>,
  { isStaleRevision, isDraft, authorityMode, summary }: ShowRestrictedShareBannerOptions,
): boolean {
  if (isStaleRevision || isDraft || !(page.status == null || page.status === PageStatusEnum.PUBLISHED)) return false;
  if (authorityMode === 'legacy') return isLinkOnlyGrant(page.grant);
  if (authorityMode === 'model') return summary?.authorityMode === 'model' && summary.linkClaimantEnabled;
  return false;
}

interface RestrictedShareBannerProps {
  pageId: string;
  /** Which rule put the banner up: the legacy RESTRICTED grant, or a policy that gives the link holder access. */
  variant?: 'legacy' | 'model';
}

/**
 * Standalone, self-contained banner (same shape as `StaleRevisionBanner`)
 * that `PageView` renders when the Page can be claimed through its link.
 * Tells the reader honestly what the recipient gets — under legacy
 * authority they become an editor, under model authority they get what the
 * policy gives anyone with the link — and lets them copy the URL. No dismiss
 * UI.
 */
export function RestrictedShareBanner({ pageId, variant = 'legacy' }: RestrictedShareBannerProps) {
  const shareUrl = buildPageShareUrl(pageId);
  const { copied, failed, copy } = useCopyFeedback();

  const label = copied ? m['page.share.copied']() : (copyFailureMessage(failed) ?? m['page.share.copy']());

  return (
    <Alert>
      <Link2 className="h-4 w-4" />
      <AlertTitle>{variant === 'model' ? m['page.share.policy_banner_title']() : m['page.share.restricted_banner_title']()}</AlertTitle>
      <AlertDescription className="w-full">
        <p>{variant === 'model' ? m['page.share.policy_banner_body']() : m['page.share.restricted_banner_body']()}</p>
        <div className="flex w-full items-center gap-2">
          <Input value={shareUrl} readOnly className="font-mono text-xs h-8 bg-muted/40" onFocus={(e) => e.currentTarget.select()} />
          <Button type="button" variant="outline" size="icon-sm" onClick={() => copy(shareUrl)} aria-label={label} title={label}>
            {copied ? (
              <Check className="h-4 w-4 text-emerald-600" />
            ) : failed ? (
              <AlertCircle className="h-4 w-4 text-destructive" />
            ) : (
              <Copy className="h-4 w-4" />
            )}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

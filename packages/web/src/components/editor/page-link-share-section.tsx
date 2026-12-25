'use client';

import * as m from '@paraglide/messages.js';
import { useId } from 'react';
import { PageLinkShareUrl } from '@/components/page-link-share-url';
import { Button } from '@/components/ui/button';
import { buildPageInviteUrl } from '@/lib/build-page-share-url';
import { displayUserName, isDeletedDisplayUser } from '@/lib/page-display-user';
import { usePageLinkClaimants, usePageLinkShareKey, useRegeneratePageLinkShare, useRevokePageLinkClaim } from '@/lib/use-page-link-share';

/** What the manager of a link-shared Page hands out, and who has joined with it. */
export function PageLinkShareSection({ pageId }: { pageId: string }) {
  const headingId = useId();
  const key = usePageLinkShareKey(pageId);
  const claimants = usePageLinkClaimants(pageId);
  const regenerate = useRegeneratePageLinkShare(pageId);
  const revoke = useRevokePageLinkClaim(pageId);
  const list = claimants.data;
  const hidden = list ? list.claimantCount - list.claimants.length : 0;

  return (
    <section className="space-y-3 rounded-md border p-3 text-sm" aria-labelledby={headingId} data-testid="page-link-share">
      <h4 id={headingId} className="font-medium">
        {m['edit.page_access.link_share_heading']()}
      </h4>
      {key.data && <PageLinkShareUrl url={buildPageInviteUrl(pageId, key.data)} />}
      {(key.isError || regenerate.isError) && (
        <p role="alert" className="text-destructive text-xs">
          {m['edit.page_access.link_share_key_failed']()}
        </p>
      )}
      <div className="space-y-1">
        <Button type="button" variant="outline" size="sm" disabled={regenerate.isPending || !key.data} onClick={() => regenerate.mutate()}>
          {m['edit.page_access.link_share_regenerate']()}
        </Button>
        <p className="text-muted-foreground text-xs">{m['edit.page_access.link_share_regenerate_help']()}</p>
      </div>

      {claimants.isError && (
        <p role="alert" className="text-destructive text-xs">
          {m['edit.page_access.link_share_claimants_failed']()}
        </p>
      )}
      {list && (
        <div className="space-y-2">
          <p className="font-medium">{m['edit.page_access.link_share_claimant_count']({ count: list.claimantCount })}</p>
          {list.claimants.length > 0 && (
            <>
              <ul className="max-h-60 divide-y overflow-y-auto rounded-md border">
                {list.claimants.map((claimant) => (
                  <li key={claimant.userId} className="flex items-center justify-between gap-2 px-3 py-1.5">
                    <span className="min-w-0 truncate">
                      {displayUserName(claimant)}
                      {!isDeletedDisplayUser(claimant) && <span className="text-muted-foreground"> @{claimant.username}</span>}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={revoke.isPending}
                      aria-label={
                        isDeletedDisplayUser(claimant)
                          ? m['edit.page_access.link_share_revoke_deleted_user']()
                          : m['edit.page_access.link_share_revoke_user']({ username: claimant.username })
                      }
                      onClick={() => revoke.mutate(claimant.userId)}
                    >
                      {m['edit.page_access.link_share_revoke']()}
                    </Button>
                  </li>
                ))}
              </ul>
              {hidden > 0 && <p className="text-muted-foreground text-xs">{m['edit.page_access.link_share_more']({ count: hidden })}</p>}
              <p className="text-muted-foreground text-xs">{m['edit.page_access.link_share_revoke_help']()}</p>
            </>
          )}
        </div>
      )}
      {revoke.isError && (
        <p role="alert" className="text-destructive text-xs">
          {m['edit.page_access.link_share_revoke_failed']()}
        </p>
      )}
    </section>
  );
}

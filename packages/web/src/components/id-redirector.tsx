'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { ErrorAlert } from '@/components/ui/error-alert';
import { PageReadForbidden } from '@/components/page-view/page-read-forbidden';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { useClaimPageLinkAccess } from '@/lib/use-claim-page-link-access';
import { usePage } from '@/lib/use-page';
import { pagePathToHref } from '@/lib/page-path';
import { skipRouteFocusFor } from '@/lib/use-route-focus';
import { m } from '@paraglide/messages.js';

interface IdRedirectorProps {
  pageId: string;
}

export function IdRedirector({ pageId }: IdRedirectorProps) {
  const router = useRouter();
  // feature-restricted-grant-share-banner Phase 1 — id-URL landings must
  // go through `POST /pages/link-access` (grant-on-first-access for
  // GRANT_RESTRICTED pages), not the plain read-only `usePage({ page_id })`
  // — otherwise a GRANT_RESTRICTED page's share URL never actually invites
  // its first visitor into `grantedUsers`.
  const { page, isLoading, isError, error, notFound, notGranted } = useClaimPageLinkAccess(pageId);
  // The claim hides a Page the caller may not read the same as an absent one; the page read tells the two apart.
  const pageRead = usePage({ page_id: notFound ? pageId : undefined });

  // Use replace (not push) so the id URL stays out of browser history. The
  // replace is still part of opening the id URL, so the shell must not move
  // focus for it (see `skipRouteFocusFor`).
  useEffect(() => {
    if (page?.path) {
      skipRouteFocusFor(page.path);
      router.replace(pagePathToHref(page.path));
    }
  }, [page?.path, router]);

  if (page) {
    return <LoadingSpinner message={m['page.redirecting']({ path: page.path })} />;
  }

  if (isLoading || pageRead.isLoading) {
    return <LoadingSpinner message={m['page.id_redirector_looking_up']()} />;
  }

  if (notGranted || pageRead.notGranted) {
    return <PageReadForbidden />;
  }

  if (notFound) {
    return (
      <NotFoundCard
        title={m['page.not_found_title']()}
        description={
          <>
            <code className="bg-muted px-2 py-0.5 rounded">{pageId}</code>
            <span className="ml-1">{m['page.id_redirector_not_found_description']()}</span>
          </>
        }
        body={m['page.id_redirector_not_found_body']()}
        actions={
          <div className="flex gap-2">
            <Button variant="default" onClick={() => router.push('/')}>
              {m['common.go_home']()}
            </Button>
            <Button variant="outline" onClick={() => router.back()}>
              {m['common.go_back']()}
            </Button>
          </div>
        }
      />
    );
  }

  if (isError) {
    return <ErrorAlert message={m['page.id_redirector_failed']({ message: error?.message || m['common.try_again_later']() })} />;
  }

  return null;
}

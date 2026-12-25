'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { ErrorAlert } from '@/components/ui/error-alert';
import { PageLinkShareUnavailable } from '@/components/page-view/page-link-share-unavailable';
import { PageReadForbidden } from '@/components/page-view/page-read-forbidden';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { markLinkShareLanding } from '@/lib/link-share-landing';
import { useClaimPageLinkAccess } from '@/lib/use-claim-page-link-access';
import { usePage } from '@/lib/use-page';
import { pagePathToHref } from '@/lib/page-path';
import { skipRouteFocusFor } from '@/lib/use-route-focus';
import * as m from '@paraglide/messages.js';

/** A value of any other shape (a share URL cut off part-way) cannot claim, so the id URL only reads the Page. */
const ACCESS_KEY_SHAPE = /^[A-Za-z0-9_-]{22}$/;

interface IdRedirectorProps {
  pageId: string;
  /** The `access` value of a share URL; without one the id URL only reads the Page. */
  accessKey?: string | null;
}

export function IdRedirector({ pageId, accessKey }: IdRedirectorProps) {
  const router = useRouter();
  // Kept from the first render: the key leaves the URL below, and the prop goes with it.
  const [key] = useState(() => (accessKey && ACCESS_KEY_SHAPE.test(accessKey) ? accessKey : null));
  const claim = useClaimPageLinkAccess(pageId, key);
  // Without a key this read resolves the id. With one, the claim hides a Page the caller may not read the same as an
  // absent one, and this read tells the two apart.
  const read = usePage({ page_id: !key || claim.notFound ? pageId : undefined });
  const { page, isError, error, notFound, notGranted } = key ? claim : read;
  const isLoading = claim.isLoading || read.isLoading;

  // A 401 keeps the key: the login round trip builds its return URL from the current one.
  useEffect(() => {
    if (!claim.answered) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('access')) return;
    url.searchParams.delete('access');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, [claim.answered]);

  // Arriving through a share link is not a read; the page view this redirects to takes the mark. Declared before the
  // redirect so the mark is there when that view mounts. A portal (trailing slash) is not drawn by the page view, so a
  // mark left for one would stay behind and swallow a later read.
  useEffect(() => {
    if (key && page?._id && !page.path.endsWith('/')) markLinkShareLanding(page._id);
  }, [key, page?._id, page?.path]);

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

  if (isLoading) {
    return <LoadingSpinner message={m['page.id_redirector_looking_up']()} />;
  }

  if (key && claim.linkShareUnavailable) {
    return <PageLinkShareUnavailable />;
  }

  if (notGranted || read.notGranted) {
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

'use client';

import * as m from '@paraglide/messages.js';
import { notFound, usePathname, useSearchParams } from 'next/navigation';
import { IdRedirector } from '@/components/id-redirector';
import { PageList } from '@/components/page-list/page-list';
import { PageView } from '@/components/page-view';
import { UserDirectoryPreview } from '@/components/user-directory/user-directory-preview';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { isObjectId } from '@/lib/object-id';
import { decodePagePathFromUrl, isReservedPagePath, pageDisplayName } from '@/lib/page-path';
import { usePageTitle } from '@/lib/use-page-title';

export default function CatchAllPage() {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const redirectFrom = searchParams.get('redirectFrom');
  const revisionId = searchParams.get('revision_id') || undefined;

  // Next.js usePathname() returns URL-encoded paths (e.g., /%E3%83%A6%E3%83%BC%E3%82%B6%E3%83%BC).
  // Decode so the value matches what the API expects — and follow legacy
  // Crowi by reading `+` as a space (the readable URL form of a space in
  // a page path; see decodePagePathFromUrl).
  const path = pathname === '/' ? '/' : decodePagePathFromUrl(pathname);
  const isPortalPath = path.endsWith('/');
  // `/user/` is the member directory: a portal-style list page that leads
  // with the user roster and forbids creating a portal document of its own.
  const isUserDirectory = path === '/user/';
  const segments = path.split('/').filter(Boolean);

  // Only the last path segment names the tab (e.g.
  // /crowi/rfc/0001-plugin-architecture → "0001-plugin-architecture");
  // the top page has no segment.
  usePageTitle(pageDisplayName(path) || null);

  // Reserved system / backend routes (`/api/*`, `/paste`, `/comments`, …)
  // are not wiki pages. Most have their own Next route, but the ones without
  // (and the reverse-proxied `/api/*`) leak to this catch-all, where they
  // must NOT render the "create this page" affordance for a path the server
  // would refuse to create. 404 instead.
  // The server mirrors this in `Page.isCreatableName`.
  if (isReservedPagePath(path)) {
    notFound();
  }

  // Single-segment 24-char hex ObjectId → resolve to the page's actual path.
  if (segments.length === 1 && isObjectId(segments[0])) {
    return <IdRedirector key={segments[0]} pageId={segments[0]} accessKey={searchParams.get('access')} />;
  }

  return (
    <>
      {redirectFrom && (
        <Alert className="mb-6">
          <AlertDescription>
            {m['page.redirected_from']()} <code className="bg-muted px-2 py-0.5 rounded">{redirectFrom}</code>
          </AlertDescription>
        </Alert>
      )}

      {isUserDirectory ? (
        <div className="space-y-8">
          <UserDirectoryPreview />
          <PageList initialParams={{ path }} disableCreatePortal />
        </div>
      ) : isPortalPath ? (
        <PageList initialParams={{ path, revision_id: revisionId }} />
      ) : (
        <PageView path={path} revisionId={revisionId} />
      )}
    </>
  );
}

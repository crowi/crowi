'use client';

import * as m from '@paraglide/messages.js';
import { UserX } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useRef, useState } from 'react';
import { PageContent, PageHeader } from '@/components/page-view';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { UserBookmarks, UserProfile, type UserProfileTab, UserRecentPages, UserSubpages } from '@/components/user-page';
import { useCanEditPageBodyInWeb } from '@/lib/use-page-level-gate';
import { usePage } from '@/lib/use-page';
import { usePageTitle } from '@/lib/use-page-title';
import { useUserPage } from '@/lib/use-user-page';

interface UserPageProps {
  params: Promise<{
    username: string;
  }>;
}

export default function UserPage({ params }: UserPageProps) {
  const { username } = use(params);
  const router = useRouter();
  const { data, isLoading, error } = useUserPage(username);

  usePageTitle(username);

  // Crowi convention: a wiki page may live at /user/<username>. When it
  // exists, it renders below the profile cover (same path the legacy
  // app served via the `userPage` template).
  const userPagePath = `/user/${username}`;
  const { page: userPageDoc, notFound: userPageNotFound, isFetching: userPageFetching, isError: userPageError } = usePage({ path: userPagePath });
  const canEditUserPage = useCanEditPageBodyInWeb(userPageDoc?._id ?? null, userPageDoc);

  const [activeTab, setActiveTab] = useState<UserProfileTab>('pages');
  const tabsRef = useRef<HTMLDivElement>(null);

  const handleStatClick = (tab: UserProfileTab) => {
    setActiveTab(tab);
    tabsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (isLoading) {
    return <LoadingSpinner message={m['user_page.loading_profile']()} className="py-12" />;
  }

  if (error) {
    // A /user/<x> for a non-existent account is a dead end, not a page to
    // create — show a friendly "no such user" with a link back to the
    // members list (never the default 404 or a create-page prompt).
    if (error.message === 'User not found') {
      return (
        <NotFoundCard
          title={m['user_page.not_found_title']()}
          icon={UserX}
          description={m['user_page.not_found_description']({ username })}
          actions={
            <Button asChild variant="outline">
              <Link href="/_user">{m['user_page.not_found_to_members']()}</Link>
            </Button>
          }
        />
      );
    }
    return <ErrorAlert message={m['user_page.failed_to_load_profile']()} />;
  }

  if (!data) {
    return null;
  }

  const hasUserPage = userPageDoc && !userPageNotFound;

  return (
    <div>
      <UserProfile user={data.user} createdPagesCount={data.createdPagesCount} bookmarksCount={data.bookmarksCount} onStatClick={handleStatClick} />

      {hasUserPage && (
        <article className="space-y-12">
          <PageHeader
            page={userPageDoc}
            onEdit={canEditUserPage ? () => router.push(`/_edit?page_id=${encodeURIComponent(userPageDoc._id)}`) : undefined}
            showActions
            showTitle={false}
            showMeta={false}
            pageQueryStatus={{ isFetching: userPageFetching, isError: userPageError }}
          />
          <PageContent page={userPageDoc} />
        </article>
      )}

      <hr className="my-10 border-foreground/10" />

      <div ref={tabsRef} className="scroll-mt-24">
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as UserProfileTab)} className="w-full">
          <TabsList className="w-full justify-start">
            <TabsTrigger value="pages">{m['user_page.tab_pages']()}</TabsTrigger>
            <TabsTrigger value="bookmarks">{m['user_page.tab_bookmarks']()}</TabsTrigger>
            <TabsTrigger value="subpages">{m['user_page.tab_subpages']()}</TabsTrigger>
          </TabsList>

          <TabsContent value="pages" className="mt-4">
            <UserRecentPages username={username} preview previewLimit={10} />
          </TabsContent>

          <TabsContent value="bookmarks" className="mt-4">
            <UserBookmarks username={username} preview previewLimit={10} />
          </TabsContent>

          <TabsContent value="subpages" className="mt-4">
            <UserSubpages username={username} preview previewLimit={10} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}

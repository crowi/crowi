'use client';

import { Suspense } from 'react';
import { FeedListPage } from '@/components/feeds/feed-list';
import { PageRowsSkeleton } from '@/components/page-list/page-list-shared';

export default function FeedsPage() {
  // `useSearchParams` needs a Suspense boundary in the App Router.
  return (
    <Suspense fallback={<PageRowsSkeleton rows={5} />}>
      <FeedListPage />
    </Suspense>
  );
}

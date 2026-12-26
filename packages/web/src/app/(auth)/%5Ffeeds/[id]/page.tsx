'use client';

import { Suspense, use } from 'react';
import { FeedReader } from '@/components/feeds/feed-reader';

interface FeedPageProps {
  params: Promise<{ id: string }>;
}

export default function FeedPage({ params }: FeedPageProps) {
  const { id } = use(params);
  return (
    <Suspense>
      <FeedReader key={id} id={id} />
    </Suspense>
  );
}

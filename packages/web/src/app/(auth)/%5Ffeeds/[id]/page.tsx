'use client';

import { use } from 'react';
import { FeedView } from '@/components/feeds/feed-view';

interface FeedPageProps {
  params: Promise<{ id: string }>;
}

export default function FeedPage({ params }: FeedPageProps) {
  const { id } = use(params);
  return <FeedView key={id} id={id} />;
}

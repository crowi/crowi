'use client';

import { use } from 'react';
import { FeedNotifySettings } from '@/components/feeds/feed-notify-settings';

interface FeedNotifyPageProps {
  params: Promise<{ id: string }>;
}

export default function FeedNotifyPage({ params }: FeedNotifyPageProps) {
  const { id } = use(params);
  return <FeedNotifySettings id={id} />;
}

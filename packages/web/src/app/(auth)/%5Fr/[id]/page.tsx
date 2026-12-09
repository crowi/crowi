'use client';

import { use } from 'react';
import { notFound, useSearchParams } from 'next/navigation';
import { IdRedirector } from '@/components/id-redirector';
import { isObjectId } from '@/lib/object-id';

interface IdRedirectAliasPageProps {
  params: Promise<{
    id: string;
  }>;
}

export default function IdRedirectAliasPage({ params }: IdRedirectAliasPageProps) {
  const { id } = use(params);
  const accessKey = useSearchParams().get('access');

  if (!isObjectId(id)) {
    notFound();
  }

  return <IdRedirector key={id} pageId={id} accessKey={accessKey} />;
}

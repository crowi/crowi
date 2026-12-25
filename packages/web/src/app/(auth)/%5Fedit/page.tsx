import { Suspense } from 'react';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { EditPageClient } from './edit-page-client';
import { initRequestLocale } from '@/lib/request-locale';
import * as m from '@paraglide/messages.js';

export default async function EditPage() {
  await initRequestLocale();
  return (
    <Suspense fallback={<LoadingSpinner message={m['edit.editor_loading']()} />}>
      <EditPageClient />
    </Suspense>
  );
}

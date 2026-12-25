'use client';

import * as m from '@paraglide/messages.js';
import { Link2Off } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * What opening a shared URL shows when the Page is known to the caller but the link no longer works: its key is
 * stale, or the Page no longer shares by link. Like `PageReadForbidden`, it offers nothing to create at the path.
 */
export function PageLinkShareUnavailable() {
  const router = useRouter();
  return (
    <Card className="border-amber-200 dark:border-amber-800">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Link2Off className="h-5 w-5 shrink-0 text-amber-500" aria-hidden="true" />
          <CardTitle>{m['page.share.link_unavailable_title']()}</CardTitle>
        </div>
        <CardDescription>{m['page.share.link_unavailable_body']()}</CardDescription>
        <div className="mt-2">
          <Button variant="outline" onClick={() => router.back()}>
            {m['common.go_back']()}
          </Button>
        </div>
      </CardHeader>
    </Card>
  );
}

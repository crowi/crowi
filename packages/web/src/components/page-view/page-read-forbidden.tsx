'use client';

import * as m from '@paraglide/messages.js';
import { Lock } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * What a direct visit to a Page the caller may not read shows (the page read answered 403). It offers no way to
 * create anything at the path: the Page is there, only not readable.
 */
export function PageReadForbidden() {
  const router = useRouter();
  return (
    <Card className="border-amber-200 dark:border-amber-800">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Lock className="h-5 w-5 shrink-0 text-amber-500" aria-hidden="true" />
          <CardTitle>{m['page.read_forbidden_title']()}</CardTitle>
        </div>
        <CardDescription>{m['page.read_forbidden_body']()}</CardDescription>
        <div className="mt-2">
          <Button variant="outline" onClick={() => router.back()}>
            {m['common.go_back']()}
          </Button>
        </div>
      </CardHeader>
    </Card>
  );
}

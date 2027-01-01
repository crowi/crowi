'use client';

import type { PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Compass } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { PortalizeDialog } from './lazy-move-dialogs';

/**
 * Portalize prompt card — a non-modal banner that opens the PortalizeDialog
 * for `page`. Shared by two surfaces, each supplying its own `title` /
 * `description`:
 *   - the `/foo/` list view, when a content page lives at `/foo` (§4)
 *   - the `/foo` content view, when descendant pages live under `/foo/…`
 *
 * `description` is a ReactNode so a caller can embed a link (e.g. the
 * list-view banner links the content page's path).
 */
export function PortalizeBanner({ page, title, description }: { page: PageWithRevision; title: string; description: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    // Text left, action right (wrapping to its own row on narrow viewports) —
    // mirrors the draft-notice Alert so prompt cards read consistently.
    <Card className="gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <Compass className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{title}</p>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
      </div>
      <Button size="sm" onClick={() => setOpen(true)} className="shrink-0">
        <Compass className="mr-1.5 h-4 w-4" />
        {m['page_list.portalize_banner_action']()}
      </Button>
      <PortalizeDialog page={page} open={open} onOpenChange={setOpen} />
    </Card>
  );
}

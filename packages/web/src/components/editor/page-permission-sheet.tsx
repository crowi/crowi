'use client';

import * as m from '@paraglide/messages.js';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { useForceCloseable } from '@/lib/use-force-closeable';
import { isPortalPagePath } from '@/lib/use-page-access';
import { PageAccessTooltip } from './page-access-tooltip';
import { PagePermissionPanel } from './page-permission-panel';

interface PagePermissionSheetProps {
  pageId: string;
  pagePath: string;
  /** Close the Sheet when the header compacts; a sent request stays with the client store. */
  forceClose?: boolean;
}

/**
 * The page header's entry to a Page's access, offered to every authenticated reader once the wiki decides with
 * model authority. The Sheet is application UI portaled to the body, outside the Page content.
 */
export function PagePermissionSheet({ pageId, pagePath, forceClose = false }: PagePermissionSheetProps) {
  const [open, setOpen] = useForceCloseable(forceClose);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <PageAccessTooltip pageId={pageId}>
        <SheetTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={m['edit.page_access.open']()}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <ShieldCheck className="h-4 w-4" />
          </Button>
        </SheetTrigger>
      </PageAccessTooltip>
      <SheetContent side="right" className="w-full max-w-full overflow-y-auto sm:max-w-2xl" data-testid="page-permission-sheet">
        <SheetHeader className="pr-8">
          <SheetTitle>{m['edit.page_access.title']()}</SheetTitle>
          <SheetDescription>{isPortalPagePath(pagePath) ? m['edit.page_access.description_portal']() : m['edit.page_access.description']()}</SheetDescription>
        </SheetHeader>
        <PagePermissionPanel pageId={pageId} pagePath={pagePath} open={open} />
      </SheetContent>
    </Sheet>
  );
}

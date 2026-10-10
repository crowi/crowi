'use client';

import { m } from '@paraglide/messages.js';
import { SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { GrantSelect } from './grant-select';
import { PagePermissionPanel } from './page-permission-panel';

export interface PageSettingsDrawerProps {
  /** The Page being edited; `null` before it is saved. */
  pageId: string | null;
  pagePath: string;
  /**
   * The authority the server reported for this open of the drawer: `null` until that read succeeds (or when it
   * failed). Only `legacy` shows the visibility selector, and only `model` shows the access panel.
   */
  authorityMode: 'legacy' | 'model' | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Current grant value (Page model constant). */
  grant?: number;
  /** Persist a new grant; passed only under legacy authority. */
  onChangeGrant?: (grant: number) => void;
  /** `true` while a grant mutation is in flight (disables the selector). */
  isGrantSaving?: boolean;
}

/**
 * Bottom drawer that gathers page-scoped editor settings behind one button next to Save: the legacy visibility
 * selector while the server decides with legacy authority, and the Page's access panel once it decides with model
 * authority. Built on the bottom `Sheet` so it slides up from the bottom edge, which reads well on mobile where the
 * footer Save row lives.
 */
export function PageSettingsDrawer({
  pageId,
  pagePath,
  authorityMode,
  open,
  onOpenChange,
  grant,
  onChangeGrant,
  isGrantSaving = false,
}: PageSettingsDrawerProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetTrigger asChild>
        <Button variant="outline" size="icon" type="button" aria-label={m['edit.page_settings']()} title={m['edit.page_settings']()}>
          <SlidersHorizontal className="h-4 w-4" />
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="mx-auto max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{m['edit.page_settings']()}</SheetTitle>
          <SheetDescription>{m['edit.page_settings_description']()}</SheetDescription>
        </SheetHeader>
        {authorityMode === 'legacy' && grant !== undefined && onChangeGrant && (
          <div className="flex items-center justify-between gap-4 py-2">
            <div className="min-w-0">
              <p className="text-sm font-medium">{m['edit.grant_label']()}</p>
              <p className="text-muted-foreground text-sm">{m['edit.grant_settings_hint']()}</p>
            </div>
            {pagePath === '/' ? (
              <p className="text-muted-foreground text-sm" data-testid="grant-top-page-public">
                {m['edit.grant_top_page_public']()}
              </p>
            ) : (
              <GrantSelect value={grant} onChange={onChangeGrant} disabled={isGrantSaving} />
            )}
          </div>
        )}
        {authorityMode === 'model' && <p className="text-muted-foreground text-sm">{m['edit.page_access.policy_managed']()}</p>}
        {authorityMode === 'model' && (
          <div className="space-y-2">
            <p className="text-sm font-medium">{m['edit.page_access.title']()}</p>
            <PagePermissionPanel pageId={pageId} pagePath={pagePath} open={open} />
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

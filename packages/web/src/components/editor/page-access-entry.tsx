'use client';

import * as m from '@paraglide/messages.js';
import { ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useAppInfo } from '@/lib/use-app-info';
import { useAuth } from '@/lib/use-auth';
import { AccessEntryTooltip } from './page-access-tooltip';
import { PagePermissionSheet } from './page-permission-sheet';

/**
 * Which access UI a header shows. The legacy grant describes access only while the server decides with legacy
 * authority; under model authority, or before the authority is known, it would describe nothing true. The access
 * entry is offered to a signed-in reader once the server decides with model authority.
 */
export function usePageAccessEntry(): { showLegacyGrant: boolean; showAccess: boolean } {
  const { isAuthenticated } = useAuth();
  const { data: appInfo } = useAppInfo();
  return { showLegacyGrant: appInfo?.authorityMode === 'legacy', showAccess: isAuthenticated && appInfo?.authorityMode === 'model' };
}

type PageAccessEntryProps =
  | { kind: 'page'; pageId: string; pagePath: string; deleted?: boolean; forceClose?: boolean }
  /** A folder with no page of its own: a policy anchors on a Page, so there is nothing to set here. */
  | { kind: 'folder'; createPortal?: ReactNode };

/** The header's access button: a Page's access Sheet, or for a folder with no page, why there is nothing to set. */
export function PageAccessEntry(props: PageAccessEntryProps) {
  const { showAccess } = usePageAccessEntry();
  if (!showAccess) return null;
  if (props.kind === 'folder') return <FolderAccessNotice createPortal={props.createPortal} />;
  if (props.deleted) return null;
  return <PagePermissionSheet pageId={props.pageId} pagePath={props.pagePath} forceClose={props.forceClose} />;
}

/** The portal at the folder path is the page whose policy its subtree would inherit. */
function FolderAccessNotice({ createPortal }: { createPortal?: ReactNode }) {
  return (
    <Dialog>
      <AccessEntryTooltip>
        <DialogTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={m['edit.page_access.open']()}>
            <ShieldCheck className="h-4 w-4 text-muted-foreground" />
          </Button>
        </DialogTrigger>
      </AccessEntryTooltip>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            {m['page_list.folder_access_title']()}
          </DialogTitle>
          <DialogDescription>{m['page_list.folder_access_body']()}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{m['page_list.portal_help_close']()}</Button>
          </DialogClose>
          {createPortal}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

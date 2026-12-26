'use client';

import * as m from '@paraglide/messages.js';
import { Loader2 } from 'lucide-react';
import { useRef } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { FeedForbiddenError, useAdminDeleteFeed, useDeleteFeed } from '@/lib/use-feeds';

export type FeedDeleteMode = 'owner' | 'admin';

export interface FeedDeleteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  feed: { id: string; name: string };
  mode: FeedDeleteMode;
  /** Called once the feed is gone (including a feed somebody else had already deleted). */
  onDeleted?: () => void;
  /** Where focus goes when the dialog closes; the control that opened it. */
  returnFocusTo?: HTMLElement | null;
  /** Where focus goes after a delete instead, when `returnFocusTo` is about to be removed with the feed. */
  focusAfterDelete?: () => HTMLElement | null;
}

const COPY: Record<FeedDeleteMode, { title: (name: string) => string; body: () => string }> = {
  owner: { title: (name) => m['feeds.view.delete_owner_title']({ name }), body: () => m['feeds.view.delete_owner_body']() },
  admin: { title: (name) => m['feeds.view.delete_admin_title']({ name }), body: () => m['feeds.view.delete_admin_body']() },
};

export function FeedDeleteDialog({ open, onOpenChange, feed, mode, onDeleted, returnFocusTo, focusAfterDelete }: FeedDeleteDialogProps) {
  const ownerDelete = useDeleteFeed();
  const adminDelete = useAdminDeleteFeed();
  const remove = mode === 'admin' ? adminDelete : ownerDelete;
  const deleted = useRef(false);

  const close = () => {
    ownerDelete.reset();
    adminDelete.reset();
    onOpenChange(false);
  };

  const confirm = async () => {
    try {
      // Awaited rather than passed as a callback, which is dropped if the list unmounts this dialog's row.
      await remove.mutateAsync(feed.id);
    } catch {
      return; // `remove.error` shows it inside the dialog.
    }
    deleted.current = true;
    close();
    onDeleted?.();
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !remove.isPending && close()}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          const target = deleted.current && focusAfterDelete ? focusAfterDelete() : returnFocusTo;
          deleted.current = false;
          if (!target?.isConnected) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <AlertDialogHeader className="min-w-0">
          <AlertDialogTitle className="leading-snug [overflow-wrap:anywhere]">{COPY[mode].title(feed.name)}</AlertDialogTitle>
          <AlertDialogDescription>{COPY[mode].body()}</AlertDialogDescription>
        </AlertDialogHeader>

        {remove.error && <ErrorAlert message={remove.error instanceof FeedForbiddenError ? m['feeds.delete.forbidden']() : m['feeds.delete.error']()} />}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>{m['feeds.view.delete_cancel']()}</AlertDialogCancel>
          {/* Not `AlertDialogAction`, which closes the dialog on click even when the request fails. */}
          <Button variant="destructive" onClick={() => void confirm()} disabled={remove.isPending}>
            {remove.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {m['feeds.view.delete_confirm']()}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

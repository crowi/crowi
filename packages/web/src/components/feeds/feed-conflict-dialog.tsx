'use client';

import { m } from '@paraglide/messages.js';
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

export interface FeedConflictDialogProps {
  open: boolean;
  onKeepEditing: () => void;
  onLoad: () => void;
  onOverwrite: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/** Asked when a save finds that the feed was changed elsewhere. Escape and the first focus keep editing. */
export function FeedConflictDialog({ open, onKeepEditing, onLoad, onOverwrite, onCloseAutoFocus }: FeedConflictDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onKeepEditing()}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="leading-snug">{m['feeds.sync.conflict_title']()}</AlertDialogTitle>
          <AlertDialogDescription>{m['feeds.sync.conflict_body']()}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-row flex-wrap justify-end">
          <AlertDialogCancel className="border-0 bg-transparent shadow-none">{m['feeds.sync.keep_editing']()}</AlertDialogCancel>
          <Button type="button" variant="outline" onClick={onLoad}>
            {m['feeds.sync.load']()}
          </Button>
          <Button type="button" onClick={onOverwrite}>
            {m['feeds.sync.overwrite']()}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

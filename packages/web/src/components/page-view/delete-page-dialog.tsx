'use client';

import type { MovePreview } from '@crowi/api-contract';
import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  confirmationFieldsOf,
  HierarchyPendingError,
  HierarchyReviewRequiredError,
  reviewNeedsConfirmation,
  useDeletePage,
  useTrashPreview,
} from '@/lib/use-page-mutations';
import { pagePathToHref } from '@/lib/page-path';
import * as m from '@paraglide/messages.js';
import { canConfirmReview, HierarchyReviewPanel } from './hierarchy-review-panel';

interface DeletePageDialogProps {
  pageId: string;
  pagePath: string;
  revisionId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Compute the navigation target after a soft delete: the parent path of the
 * deleted page. Mirrors the legacy React UI which fell back to the parent
 * directory after deletion. Defensive against `/` (root is non-deletable but
 * we still avoid an empty string return).
 */
function parentPathOf(path: string): string {
  if (path === '/' || path === '') return '/';
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  const lastSlash = trimmed.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return trimmed.slice(0, lastSlash);
}

export function DeletePageDialog({ pageId, pagePath, revisionId, open, onOpenChange }: DeletePageDialogProps) {
  const router = useRouter();
  const [completely, setCompletelyState] = useState(false);
  const completelyId = useId();
  const deleteMutation = useDeletePage();
  const previewMutation = useTrashPreview();
  // RFC-0026 M: a move to the trash under page-level permissions is reviewed first; a hard delete has no review.
  const [review, setReview] = useState<MovePreview | null>(null);
  const [destructiveAcknowledged, setDestructiveAcknowledged] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'pending'; text: string } | null>(null);
  const isPending = deleteMutation.isPending || previewMutation.isPending;

  const setCompletely = (value: boolean) => {
    setCompletelyState(value);
    setReview(null);
    setDestructiveAcknowledged(false);
  };

  const handleConfirm = async () => {
    setMessage(null);
    try {
      let confirmation = {};
      if (!completely) {
        let reviewed = review;
        if (!reviewed) {
          reviewed = await previewMutation.mutateAsync({ page_id: pageId });
          if (reviewNeedsConfirmation(reviewed)) {
            setReview(reviewed);
            return;
          }
        } else if (!canConfirmReview(reviewed, { destructiveAcknowledged })) {
          return;
        }
        confirmation = confirmationFieldsOf(reviewed, { destructiveAcknowledged });
      }
      await deleteMutation.mutateAsync({ page_id: pageId, revision_id: revisionId, completely: completely || undefined, ...confirmation });
      onOpenChange(false);
      // Soft delete: navigate to parent path (legacy behavior).
      // Hard delete: same — the page no longer exists, so parent is the safest target.
      router.replace(pagePathToHref(parentPathOf(pagePath)));
    } catch (err) {
      if (err instanceof HierarchyPendingError) {
        // Accepted but not finished: the page may still be where it was. Deleting again continues the same operation.
        setMessage({ kind: 'pending', text: err.message });
        return;
      }
      if (err instanceof HierarchyReviewRequiredError) {
        setReview(null);
        setDestructiveAcknowledged(false);
        setMessage({ kind: 'error', text: m['page.hierarchy.stale']() });
        return;
      }
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : m['errors.delete_failed']() });
    }
  };

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      // Reset transient state when the dialog closes so reopening starts clean.
      setCompletely(false);
      setMessage(null);
      deleteMutation.reset();
      previewMutation.reset();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m['page.delete.title']()}</DialogTitle>
          <DialogDescription>
            {completely ? m['page.delete.description_hard']({ path: pagePath }) : m['page.delete.description_soft']({ path: pagePath })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2 py-2">
          <input
            id={completelyId}
            type="checkbox"
            checked={completely}
            onChange={(e) => setCompletely(e.target.checked)}
            disabled={isPending}
            className="h-4 w-4 rounded border-input"
          />
          <label htmlFor={completelyId} className="text-sm">
            {m['page.delete.completely_label']()}
          </label>
        </div>

        {review && !completely && (
          <HierarchyReviewPanel
            preview={review}
            operation={{ kind: 'trash', path: pagePath }}
            strategy={null}
            onStrategyChange={() => undefined}
            destructiveAcknowledged={destructiveAcknowledged}
            onDestructiveAcknowledgedChange={setDestructiveAcknowledged}
            disabled={isPending}
          />
        )}

        {message && (
          <p
            className={message.kind === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
            role={message.kind === 'error' ? 'alert' : 'status'}
          >
            {message.text}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={isPending}>
            {m['page.delete.cancel']()}
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirm}
            disabled={isPending || (review !== null && !completely && !canConfirmReview(review, { destructiveAcknowledged }))}
          >
            {isPending ? (
              <>
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                {m['page.delete.submit_pending']()}
              </>
            ) : completely ? (
              m['page.delete.submit_hard']()
            ) : review ? (
              m['page.hierarchy.confirm']()
            ) : (
              m['page.delete.submit_soft']()
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

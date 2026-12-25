'use client';

import type { MovePreview, MoveStrategy, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { AlertCircle, ArrowDown, Compass, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { pagePathToHref } from '@/lib/page-path';
import {
  confirmationFieldsOf,
  HierarchyPendingError,
  HierarchyReviewRequiredError,
  PageRevisionConflictError,
  reviewNeedsConfirmation,
  useMovePreview,
  useRenamePage,
} from '@/lib/use-page-mutations';
import { canConfirmReview, HierarchyReviewPanel } from './hierarchy-review-panel';

/**
 * "Portalize" confirmation dialog (feature-update-pages-list-ux §3 / §4).
 *
 * Turns a content page `/some-page` into the portal `/some-page/` by moving
 * it (a single-page rename, descendants untouched — they already sit under
 * `/some-page/...`). The move leaves a redirect at the old content path so
 * existing links / bookmarks to `/some-page` keep resolving to the new
 * portal (same as every other rename). That redirect stub has `redirectTo`
 * set, so it is hidden from listings and the server-side twin guard (§6)
 * ignores it — the `/x` ↔ `/x/` *content* double-state still can't come back.
 *
 * Shared by two entry points, both passing the content page as `page`:
 *   - the page dot-menu "Portalize" item (`PageActionsMenu`)
 *   - the `/some-page/` list-view portalize banner (`PageList`)
 *
 * On success it navigates to the new portal path; the rename mutation's
 * `onSuccess` invalidates the page / list caches so the destination re-fetches
 * with the page now living as the portal document.
 */
export function PortalizeDialog({ page, open, onOpenChange }: { page: PageWithRevision; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>{open && <PortalizeDialogBody page={page} onOpenChange={onOpenChange} />}</DialogContent>
    </Dialog>
  );
}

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

function PortalizeDialogBody({ page, onOpenChange }: { page: PageWithRevision; onOpenChange: (open: boolean) => void }) {
  const router = useRouter();
  const renameMutation = useRenamePage();
  const previewMutation = useMovePreview();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // RFC-0026 M: the review under page-level permissions, and what the user chose in it.
  const [review, setReview] = useState<MovePreview | null>(null);
  const [strategy, setStrategy] = useState<MoveStrategy | null>(null);
  const [destructiveAcknowledged, setDestructiveAcknowledged] = useState(false);

  // The source is always a content path (the menu / banner only offer this
  // for `!page.path.endsWith('/')`); the portal is the same path with a
  // trailing slash.
  const fromPath = page.path;
  const toPath = `${page.path}/`;
  const isSubmitting = renameMutation.isPending || previewMutation.isPending;
  // Leave a redirect at the old content path so existing links / bookmarks to `/some-page` keep resolving to the new
  // portal — the same as every other rename. The preview is sent the same value the execute is.
  const previewRequest = (chosen: MoveStrategy | null) => ({
    page_id: page._id,
    new_path: toPath,
    include_descendants: false,
    create_redirect: true,
    ...(chosen ? { strategy: chosen } : {}),
  });

  const chooseStrategy = async (chosen: MoveStrategy) => {
    setStrategy(chosen);
    setDestructiveAcknowledged(false);
    try {
      setReview(await previewMutation.mutateAsync(previewRequest(chosen)));
    } catch (err) {
      setError(err instanceof Error ? err.message : m['page.portalize.failed']());
    }
  };

  const handlePortalize = async () => {
    setError(null);
    setNotice(null);
    try {
      let reviewed = review;
      if (!reviewed) {
        reviewed = await previewMutation.mutateAsync(previewRequest(strategy));
        if (reviewNeedsConfirmation(reviewed)) {
          setReview(reviewed);
          return;
        }
      } else if (!canConfirmReview(reviewed, { destructiveAcknowledged })) {
        return;
      }
      const result = await renameMutation.mutateAsync({
        ...previewRequest(null),
        revision_id: page.revision?._id,
        ...confirmationFieldsOf(reviewed, { strategy, destructiveAcknowledged }),
      });
      onOpenChange(false);
      router.push(pagePathToHref(result.page.path));
    } catch (err) {
      if (err instanceof HierarchyPendingError) {
        // Accepted but not finished: no navigation. Portalizing again continues it.
        setNotice(err.message);
        return;
      }
      if (err instanceof HierarchyReviewRequiredError) {
        setReview(null);
        setStrategy(null);
        setDestructiveAcknowledged(false);
        setError(m['page.hierarchy.stale']());
        return;
      }
      if (err instanceof PageRevisionConflictError) {
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : m['page.portalize.failed']());
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Compass className="h-5 w-5 text-primary" />
          {m['page.portalize.title']()}
        </DialogTitle>
        <DialogDescription>{m['page.portalize.description']()}</DialogDescription>
      </DialogHeader>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{m['page.portalize.error_title']()}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* From → to, stacked vertically: a long path wraps within the box
          (`break-all`, since a slash-separated path has no spaces to wrap on)
          instead of overflowing the dialog. */}
      <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3 font-mono text-sm">
        <div className="break-all text-muted-foreground">{fromPath}</div>
        <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
        <div className="break-all font-medium text-foreground">{toPath}</div>
      </div>

      <p className="text-xs text-muted-foreground">{m['page.portalize.redirect_note']()}</p>

      {notice && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      {review && (
        <HierarchyReviewPanel
          preview={review}
          operation={{ kind: 'move', fromPath, toPath, subtree: false }}
          strategy={strategy}
          onStrategyChange={chooseStrategy}
          destructiveAcknowledged={destructiveAcknowledged}
          onDestructiveAcknowledgedChange={setDestructiveAcknowledged}
          disabled={isSubmitting}
        />
      )}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={isSubmitting}>
            {m['page.portalize.cancel']()}
          </Button>
        </DialogClose>
        <Button type="button" onClick={handlePortalize} disabled={isSubmitting || (review !== null && !canConfirmReview(review, { destructiveAcknowledged }))}>
          {isSubmitting && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {review ? m['page.hierarchy.confirm']() : m['page.portalize.submit']()}
        </Button>
      </DialogFooter>
    </>
  );
}

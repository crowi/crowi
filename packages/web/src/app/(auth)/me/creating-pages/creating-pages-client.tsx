'use client';

import type { DraftSummary } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { FileText, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { CreatePageDialog } from '@/components/create-page/create-page-dialog';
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
import { Card } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { formatDistanceToNow } from '@/lib/date-utils';
import { notify } from '@/lib/notify';
import { pagePathToHref } from '@/lib/page-path';
import { draftEditHref, useCancelDraft, useDrafts } from '@/lib/use-drafts';
import { usePageTitle } from '@/lib/use-page-title';

/**
 * "Pages you're creating" — your own unpublished drafts. Information
 * design differs from the public page list on purpose: drafts are
 * triage material ("what was I writing? is this stale? worth keeping?"),
 * so each row leads with the path and the two timestamps that frame
 * progress, with compact icon actions on the right.
 *
 * "New page" opens the shared create-page modal rather than a local
 * path field: the modal completes against existing pages as you type,
 * which is the behaviour a bare text input here cannot match. It routes
 * to the create-mode editor, which reserves the draft — so the new page
 * lands back in this list either way.
 */
export function CreatingPagesClient() {
  usePageTitle(m['creating_pages.heading']());
  const { data, isLoading, isError } = useDrafts();
  const drafts = data?.drafts ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
            <FileText className="size-6 text-muted-foreground" />
            {m['creating_pages.heading']()}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{m['creating_pages.subheading']()}</p>
        </div>
        {/* Rooted at `/` like the header entry point: this page is a
            global draft inbox, not a location within the tree. */}
        <CreatePageDialog
          defaultDir="/"
          trigger={
            <Button className="shrink-0">
              <Plus className="mr-1 h-4 w-4" />
              {m['creating_pages.new_page_button']()}
            </Button>
          }
        />
      </div>

      <DraftsSection drafts={drafts} isLoading={isLoading} isError={isError} />
    </div>
  );
}

interface DraftsSectionProps {
  drafts: DraftSummary[];
  isLoading: boolean;
  isError: boolean;
}

function DraftsSection({ drafts, isLoading, isError }: DraftsSectionProps) {
  if (isLoading) {
    return <DraftsSkeleton />;
  }
  if (isError) {
    return <ErrorAlert message={m['creating_pages.failed_to_load']()} />;
  }
  if (drafts.length === 0) {
    return (
      <div className="rounded-lg border border-dashed py-10 text-center">
        <p className="text-sm text-muted-foreground">{m['creating_pages.empty']()}</p>
      </div>
    );
  }
  return (
    <Card className="gap-0 overflow-hidden p-0 py-0">
      <ul className="divide-y">
        {drafts.map((draft) => (
          <DraftRow key={draft.pageId} draft={draft} />
        ))}
      </ul>
    </Card>
  );
}

function DraftsSkeleton() {
  // Mirrors the real DraftRow geometry so the layout doesn't jump when
  // data lands:
  //   • outer is `flex items-center gap-3` to leave room for the right-
  //     hand action column,
  //   • inner content uses `space-y-0.5` (same as DraftRow) with h-4 for
  //     the path line and h-3 for the timestamps line,
  //   • the right column holds two icon-button placeholders sized to
  //     the Pencil / Trash ghost buttons.
  return (
    <div role="status" aria-live="polite" aria-label={m['creating_pages.loading']()}>
      <Card className="gap-0 overflow-hidden p-0 py-0" aria-hidden>
        <ul className="divide-y">
          {Array.from({ length: 3 }, (_, i) => `draft-skeleton-${i}`).map((key) => (
            <li key={key} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
                <div className="h-3 w-1/3 animate-pulse rounded bg-muted" />
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <div className="h-7 w-7 animate-pulse rounded-md bg-muted" />
                <div className="h-7 w-7 animate-pulse rounded-md bg-muted" />
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

/**
 * `updatedAt === createdAt` for a draft that was created but never
 * subsequently touched. Surfacing "edited 0 seconds after start" would
 * be noise — only show the second timestamp when the page has had
 * meaningful activity (treat anything within 1 minute as "no real edit
 * yet"). `Page.updatedAt` is bumped by the collab compaction store,
 * so it does reflect Yjs editing — unlike the revision body.
 */
function hasMeaningfulEdit(createdAt: string, updatedAt: string): boolean {
  const created = Date.parse(createdAt);
  const updated = Date.parse(updatedAt);
  if (Number.isNaN(created) || Number.isNaN(updated)) return false;
  return updated - created >= 60_000;
}

function DraftRow({ draft }: { draft: DraftSummary }) {
  const router = useRouter();
  const cancelDraft = useCancelDraft();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const editHref = draftEditHref(draft.pageId);
  // An artifact draft's body is not editable in the Web: its path links to the page view instead, and the edit
  // icon is dropped. A response from an older server has no `contentType` and means Markdown.
  const canEditInWeb = (draft.contentType ?? 'markdown') === 'markdown';
  const pathHref = canEditInWeb ? editHref : pagePathToHref(draft.path);
  const showUpdated = hasMeaningfulEdit(draft.createdAt, draft.updatedAt);

  const handleCancel = () => {
    cancelDraft.mutate(draft.pageId, {
      onSuccess: () => {
        setConfirmOpen(false);
        notify.info(m['creating_pages.cancel_success']());
      },
      onError: (err) => {
        setConfirmOpen(false);
        notify.error(err instanceof Error ? err.message : m['creating_pages.cancel_failed']());
      },
    });
  };

  return (
    <li className="group px-4 py-3 transition-colors hover:bg-accent/50">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          {/* Line 1 — path (links to the editor) */}
          <Link
            href={pathHref}
            className="block truncate font-mono text-sm font-medium text-foreground transition-colors hover:text-primary"
            title={draft.path}
          >
            {draft.path}
          </Link>

          {/* Line 2 — start / last-edit timestamps */}
          <p className="text-xs text-muted-foreground">
            {m['creating_pages.started_at']({ when: formatDistanceToNow(draft.createdAt) })}
            {showUpdated && (
              <>
                <span aria-hidden className="mx-2 text-border">
                  ·
                </span>
                {m['creating_pages.updated_at']({ when: formatDistanceToNow(draft.updatedAt) })}
              </>
            )}
          </p>
        </div>

        {/* Icon action column — Edit / Cancel. Icon-only keeps the row
            tight; aria-label + title carry the accessible label. */}
        <div className="flex shrink-0 items-center gap-1">
          {canEditInWeb && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => router.push(editHref)}
              aria-label={m['creating_pages.action_edit']()}
              title={m['creating_pages.action_edit']()}
            >
              <Pencil className="h-4 w-4" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setConfirmOpen(true)}
            aria-label={m['creating_pages.action_cancel']()}
            title={m['creating_pages.action_cancel']()}
            className="text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Controlled (no Trigger child): we close explicitly in the
          mutation callbacks so the dialog stays open while the DELETE
          is in flight. */}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m['creating_pages.cancel_dialog_title']()}</AlertDialogTitle>
            <AlertDialogDescription>{m['creating_pages.cancel_dialog_description']({ path: draft.path })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelDraft.isPending}>{m['creating_pages.cancel_dialog_keep']()}</AlertDialogCancel>
            {/* Not an AlertDialogAction: that auto-closes the dialog
                on click, which would race the async mutation. We
                close explicitly in the mutation callbacks instead. */}
            <Button variant="destructive" onClick={handleCancel} disabled={cancelDraft.isPending}>
              {cancelDraft.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Trash2 className="mr-1 h-4 w-4" />}
              {m['creating_pages.cancel_dialog_confirm']()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

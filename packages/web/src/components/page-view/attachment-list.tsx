'use client';

import { useId, useState } from 'react';
import Link from 'next/link';
import { Paperclip, FolderOpen } from 'lucide-react';
import { useAuth } from '@/lib/use-auth';
import { useAttachmentList, useRemoveAttachment } from '@/lib/use-attachments';
import { AttachmentDetailModal } from './attachment-detail-modal';
import { AttachmentThumbnail } from './attachment-thumbnail';
import type { Attachment } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

interface AttachmentListProps {
  pageId: string;
}

/** Human-readable byte size. Exported so the detail modal reuses the same format. */
export const formatBytes = (size: number): string => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

/** Whether a MIME type is an image — shared with the detail modal. */
export const isImageFormat = (fileFormat: string) => fileFormat.startsWith('image/');

/**
 * Page-footer attachment list. Mirrors the legacy Swig `<div id="page-attachment">`
 * placeholder by sitting between BacklinkList and PageComments inside the
 * page view Card. Hidden entirely when the page has no attachments — same
 * "ghost when empty" behaviour as BacklinkList.
 *
 * Attachments render as a uniform tile grid (image thumbnail or
 * file-type icon). Clicking a tile opens the detail modal; deletion
 * happens from inside that modal (open collaboration / wiki policy —
 * the server's `removeAttachment` is authenticated-only).
 *
 * Phase 7 — the list shows only attachments referenced by the page's
 * latest revision (`att.inUse`), keeping the page footer focused on the
 * files actually embedded in the current content. A "view all attachments"
 * link routes to the dedicated `/_attachments?pageId=<id>` page (built in
 * Phase 8) which surfaces every file, including ones only used by past
 * revisions.
 */
export function AttachmentList({ pageId }: AttachmentListProps) {
  const headingId = useId();
  const { user: currentUser } = useAuth();
  const { data, isLoading } = useAttachmentList(pageId);
  const removeMutation = useRemoveAttachment(pageId);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Attachment | null>(null);

  if (isLoading) return null;
  const attachments = data?.attachments ?? [];
  if (attachments.length === 0) return null;

  // Default view: only files referenced by the latest revision body.
  const inUseAttachments = attachments.filter((att) => att.inUse);

  // Wiki policy: deletion is open to any authenticated user.
  const canDelete = !!currentUser;

  // Delete invoked from the detail modal — close the modal on success so the
  // user isn't left looking at a now-deleted file.
  const handleModalDelete = async (att: Attachment) => {
    setDeleteError(null);
    try {
      await removeMutation.mutateAsync(att._id);
      setSelected(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : m['page.attachments_remove_failed']());
    }
  };

  return (
    <section className="mt-6 pt-6 border-t" aria-labelledby={headingId}>
      <h3 id={headingId} className="flex items-center gap-2 text-sm font-semibold text-muted-foreground mb-3">
        <Paperclip className="h-4 w-4" aria-hidden="true" />
        {m['page.attachments_heading']()}
      </h3>

      {inUseAttachments.length === 0 ? (
        <p className="text-sm text-muted-foreground">{m['page.attachments_none_in_use']()}</p>
      ) : (
        <ul className="grid grid-cols-3 gap-3 sm:grid-cols-5">
          {inUseAttachments.map((att) => (
            <li key={att._id}>
              <AttachmentThumbnail attachment={att} onSelect={setSelected} />
            </li>
          ))}
        </ul>
      )}

      {deleteError && (
        <p className="mt-2 text-sm text-red-600 dark:text-red-400" role="alert">
          {deleteError}
        </p>
      )}

      {/* Phase 7 — route to the full attachment listing (Phase 8 builds the
          /_attachments page). Always rendered so the rest of the page's
          files (e.g. ones only used by past revisions) stay reachable. */}
      <Link
        href={`/_attachments?pageId=${encodeURIComponent(pageId)}`}
        className="mt-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-primary"
      >
        <FolderOpen className="h-4 w-4" aria-hidden="true" />
        {m['page.attachments_view_all']()}
      </Link>

      <AttachmentDetailModal
        attachment={selected}
        open={selected !== null}
        onOpenChange={(o) => {
          if (!o) setSelected(null);
        }}
        canDelete={canDelete}
        onDelete={handleModalDelete}
        isDeleting={removeMutation.isPending}
      />
    </section>
  );
}

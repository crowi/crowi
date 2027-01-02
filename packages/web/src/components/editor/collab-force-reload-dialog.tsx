'use client';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import * as m from '@paraglide/messages.js';
import { useState } from 'react';

interface CollabForceReloadDialogProps {
  open: boolean;
  /**
   * Why the session ended: the code of a `crowi:force-reload` message, a
   * `CollabStopReason`, or `'readonly'`. It picks the wording and is never
   * shown; an unknown code reads as "the page was changed".
   */
  reason?: string;
  /**
   * Override the reload behaviour for tests. In production the default
   * `window.location.reload()` is what the user wants — they're
   * acknowledging that local Y.Doc state is now divergent from the
   * server's authoritative `Page.body`.
   */
  onReload?: () => void;
  /**
   * The text the session held when it was given up (`useCollabRecoveryBuffer#pending`). Offered for copy, download
   * and explicit discard; it is never restored into the new document from here.
   */
  recovery?: { text: string; persisted?: boolean } | null;
  /** Another kept copy waits behind this one; it is shown once this one is discarded. */
  morePending?: boolean;
  /**
   * The editor still holds text that could not be kept because both copies were pending. Reload stays disabled until
   * a copy is discarded and that text is kept.
   */
  textNotKept?: boolean;
  /**
   * A copy waiting behind this one lives only in this tab's memory (the browser refused to store it). Reload stays
   * disabled until it is shown (this one discarded) and handled.
   */
  otherCopyUnpersisted?: boolean;
  /** The user discarded the recovered text, or finished with it after copying / downloading. */
  onResolveRecovery?: () => void;
  /** Override the download for tests. */
  onDownload?: (text: string) => void;
}

const CHANGED_MESSAGE = { title: m['collab.stopped_changed_title'], description: m['collab.stopped_changed_description'] };

/** What to tell the user for each reason that says more than "the page was changed". The code itself is never shown. */
const REASON_MESSAGES: ReadonlyMap<string, typeof CHANGED_MESSAGE> = new Map([
  ['page-renamed', { title: m['collab.stopped_renamed_title'], description: m['collab.stopped_renamed_description'] }],
  ['page-deleted', { title: m['collab.stopped_deleted_title'], description: m['collab.stopped_deleted_description'] }],
  ['revoked', { title: m['collab.stopped_revoked_title'], description: m['collab.stopped_revoked_description'] }],
  ['unavailable', { title: m['collab.stopped_unavailable_title'], description: m['collab.stopped_unavailable_description'] }],
  ['readonly', { title: m['collab.stopped_readonly_title'], description: m['collab.stopped_readonly_description'] }],
]);

function downloadText(text: string): void {
  if (typeof window === 'undefined') return;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'crowi-recovered.md';
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * RFC-0003 Phase 8 — modal that announces an external page-body edit
 * detected by the collab server and prompts the user to reload. We
 * deliberately do NOT auto-reload after a countdown:
 *
 *   - the user may have local unsaved changes (in the editor before
 *     yCollab applied the server's authoritative state) — giving them
 *     a moment to copy text out is more respectful than yanking the
 *     page out from under them
 *   - the explicit click is the user's signal that they've seen the
 *     warning, which keeps blame clear if they later complain about
 *     "lost work"
 *
 * Cancel button is intentionally omitted: the editor is effectively
 * inoperable once the server-side Y.Doc has been replaced, so
 * "Cancel + keep editing the stale doc" is not a valid mode.
 *
 * When the session's text was kept for recovery, it is offered here for copy, download or discard. A copy the
 * browser refused to store lives only in this tab, so reload stays disabled until the user has downloaded or
 * discarded it.
 *
 * Controlled component: parent owns `open` so the dialog can be
 * driven by the `subscribeStateless` listener that hears
 * `crowi:force-reload` arrive.
 */
export function CollabForceReloadDialog({
  open,
  reason,
  onReload,
  recovery,
  morePending = false,
  textNotKept = false,
  otherCopyUnpersisted = false,
  onResolveRecovery,
  onDownload,
}: CollabForceReloadDialogProps) {
  const message = REASON_MESSAGES.get(reason ?? '') ?? CHANGED_MESSAGE;
  const [handled, setHandled] = useState(false);
  const [copied, setCopied] = useState(false);
  const memoryOnly = recovery != null && recovery.persisted === false;
  const reloadBlocked = (memoryOnly && !handled) || otherCopyUnpersisted || textNotKept;

  const handleReload = () => {
    if (reloadBlocked) return;
    if (onReload) {
      onReload();
      return;
    }
    // Real reload in production. Wrapped in a typeof check so SSR
    // (Next.js server-side render) doesn't blow up before hydration.
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const handleCopy = () => {
    if (!recovery) return;
    void navigator.clipboard?.writeText(recovery.text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  const handleDownload = () => {
    if (!recovery) return;
    (onDownload ?? downloadText)(recovery.text);
    setHandled(true);
  };

  const handleDiscard = () => {
    setHandled(true);
    onResolveRecovery?.();
  };

  return (
    <AlertDialog open={open}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{message.title()}</AlertDialogTitle>
          <AlertDialogDescription>{message.description()}</AlertDialogDescription>
        </AlertDialogHeader>
        {/* Every reason Reload is disabled is said here, with or without a copy on show. */}
        {memoryOnly || otherCopyUnpersisted ? (
          <p role="alert" className="text-destructive text-sm">
            {m['collab.recovery_storage_failed']()}
          </p>
        ) : null}
        {textNotKept ? (
          <p role="alert" className="text-destructive text-sm">
            {m['collab.recovery_text_not_kept']()}
          </p>
        ) : null}
        {recovery ? (
          <div className="space-y-2 text-sm" data-testid="collab-recovery-copy">
            <p>{m['collab.recovery_copy_description']()}</p>
            {morePending ? <p role="status">{m['collab.recovery_more_pending']()}</p> : null}
            <textarea
              readOnly
              aria-label={m['collab.recovery_copy_label']()}
              className="h-32 w-full rounded border p-2 font-mono text-xs"
              value={recovery.text}
            />
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={handleCopy}>
                {copied ? m['collab.recovery_copied']() : m['collab.recovery_copy']()}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={handleDownload}>
                {m['collab.recovery_download']()}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={handleDiscard}>
                {m['collab.recovery_discard_copy']()}
              </Button>
            </div>
          </div>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogAction onClick={handleReload} disabled={reloadBlocked}>
            {m['collab.force_reload_action']()}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

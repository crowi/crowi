'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { UnsavedChangesDialog } from '@/components/editor/unsaved-changes-dialog';
import { isPlainPrimaryClick } from '@/lib/is-plain-primary-click';
import { m } from '@paraglide/messages.js';

export interface UnsavedChangesGuardProps {
  /** Whether anything differs from what was loaded, whether or not it can be saved right now. */
  dirty: boolean;
  onSave: () => void;
  isSaving?: boolean;
  title?: string;
  description?: string;
  beforeUnloadMessage?: string;
}

/** The link a click would follow out of this URL inside the app, or null when the browser should handle the click itself. */
function leavingLink(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || !isPlainPrimaryClick(event) || !(event.target instanceof Element)) return null;
  const anchor = event.target.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return null;
  if (anchor.target !== '' && anchor.target !== '_self') return null;

  const url = new URL(anchor.href);
  // Another origin unloads the document, which `beforeunload` covers.
  if (url.origin !== window.location.origin) return null;
  if (url.pathname === window.location.pathname && url.search === window.location.search) return null;
  return anchor;
}

/**
 * Asks before unsaved changes are left behind: in-app links get the keep editing / discard / save
 * dialog, and closing or reloading the tab gets the browser's own prompt. Navigation by `router.push`
 * and the browser's back / forward are not intercepted.
 */
export function UnsavedChangesGuard({ dirty, onSave, isSaving, title, description, beforeUnloadMessage }: UnsavedChangesGuardProps) {
  const router = useRouter();
  const [destination, setDestination] = useState<string | null>(null);
  const linkRef = useRef<HTMLAnchorElement | null>(null);

  // Otherwise the dialog would reopen by itself the next time the form turns dirty.
  if (!dirty && destination !== null) setDestination(null);

  useEffect(() => {
    if (!dirty) return;
    const onClick = (event: MouseEvent) => {
      const anchor = leavingLink(event);
      if (!anchor) return;
      event.preventDefault();
      linkRef.current = anchor;
      const url = new URL(anchor.href);
      setDestination(`${url.pathname}${url.search}${url.hash}`);
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = beforeUnloadMessage ?? m['unsaved.beforeunload']();
    };
    // Capture phase, so the click is already prevented when Next's `Link` handler looks at it.
    document.addEventListener('click', onClick, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [dirty, beforeUnloadMessage]);

  if (!dirty) return null;

  // Saving and discarding move on, so focus must not be pulled back to the link.
  const leaveDialog = () => {
    linkRef.current = null;
    setDestination(null);
  };

  return (
    <UnsavedChangesDialog
      open={destination !== null}
      onOpenChange={(open) => !open && setDestination(null)}
      onSave={() => {
        leaveDialog();
        onSave();
      }}
      onDiscard={() => {
        leaveDialog();
        if (destination !== null) router.push(destination);
      }}
      isSaving={isSaving}
      title={title ?? m['unsaved.title']()}
      description={description ?? m['unsaved.description']()}
      // The dialog has no trigger, so Radix would leave focus nowhere.
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        const link = linkRef.current;
        linkRef.current = null;
        if (link?.isConnected) link.focus();
      }}
    />
  );
}

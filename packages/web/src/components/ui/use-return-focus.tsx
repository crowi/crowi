'use client';

import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

const DIALOG = '[role="dialog"], [role="alertdialog"]';

/** What the user last focused or pressed, leaving menus and select lists out: they are gone by the time the dialog they opened closes. */
let lastOrigin: HTMLElement | null = null;

function remember(event: Event) {
  const { target } = event;
  if (!(target instanceof Element) || target.closest('[role="menu"], [role="listbox"]')) return;
  // A button that is disabled while it saves loses the focus to the dialog around it; the button is still the origin.
  if (event.type === 'focusin' && target.matches(DIALOG)) return;
  // Safari does not focus a button that is pressed, so a press counts as well.
  lastOrigin = target.closest<HTMLElement>(FOCUSABLE);
}

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', remember, true);
  document.addEventListener('pointerdown', remember, true);
}

/** Reads the origin as the dialog renders: a field with `autoFocus` has the focus before any open event. */
function OriginProbe({ originRef }: { originRef: RefObject<HTMLElement | null> }) {
  const [origin] = useState(() => lastOrigin);
  useEffect(() => {
    originRef.current = origin;
  }, [origin, originRef]);
  return null;
}

/**
 * Radix returns the focus to the dialog's own trigger, and drops it on `body` when a dialog is opened by state instead.
 * This returns it to where the user was. Render `probe` inside the dialog's content.
 */
export function useReturnFocus(onCloseAutoFocus?: (event: Event) => void): { probe: ReactNode; handleCloseAutoFocus: (event: Event) => void } {
  const originRef = useRef<HTMLElement | null>(null);

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      onCloseAutoFocus?.(event);
      const origin = originRef.current;
      originRef.current = null;
      if (event.defaultPrevented || !origin?.isConnected) return;
      event.preventDefault();
      // Leave the focus where the screen moved it, or in another dialog that opened. A dialog around the origin takes the
      // focus on itself when it finds it lost, which is not such a move.
      const active = document.activeElement;
      if (active && active !== document.body && !(active.matches(DIALOG) && active.contains(origin))) return;
      origin.focus({ preventScroll: true });
    },
    [onCloseAutoFocus],
  );

  return { probe: <OriginProbe originRef={originRef} />, handleCloseAutoFocus };
}

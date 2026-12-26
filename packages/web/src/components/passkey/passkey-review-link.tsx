'use client';

import * as m from '@paraglide/messages.js';

/** The card's anchor. The link itself goes to the registered heading element, not to an id lookup (RFC-0026 §13 C-1). */
export const PASSKEYS_ANCHOR = 'passkeys';

let heading: HTMLElement | null = null;

/** Ref callback for the card's heading. */
export function registerPasskeysHeading(element: HTMLElement | null) {
  heading = element;
}

export function PasskeyReviewLink() {
  return (
    <a
      href={`#${PASSKEYS_ANCHOR}`}
      className="text-primary underline underline-offset-2"
      onClick={(event) => {
        event.preventDefault();
        heading?.scrollIntoView?.({ block: 'start' });
        heading?.focus();
      }}
    >
      {m['passkey.s45']()}
    </a>
  );
}

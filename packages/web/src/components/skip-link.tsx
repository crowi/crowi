'use client';

import type { MouseEvent, RefObject } from 'react';
import * as m from '@paraglide/messages.js';

/**
 * Skip-link — visually hidden until keyboard-focused, lets a keyboard user
 * jump past the header (and, in the (auth) shell, search) without tabbing
 * through it on every page. Shared by the (auth) and (admin) app shells so
 * the two identical instances can't drift; each renders it as the first
 * focusable element. The layout owns the `<main>` landmark's generated id
 * and ref: the href points at the generated id, and the click moves focus
 * through the ref, so a page body element carrying the same id cannot
 * capture the jump.
 */
export function SkipLink({ targetId, targetRef }: { targetId: string; targetRef: RefObject<HTMLElement | null> }) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const target = targetRef.current;
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.scrollIntoView({ block: 'start' });
  };
  return (
    <a
      href={`#${targetId}`}
      onClick={handleClick}
      className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {m['a11y.skip_to_content']()}
    </a>
  );
}

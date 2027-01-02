'use client';

import { type RefObject, useEffect, useState } from 'react';

/** How far below the viewport an element counts as near it. */
const NEAR_VIEWPORT_MARGIN = '300px';

/** `true` once `ref`'s element has come near the viewport, and from then on. */
export function useNearViewport(ref: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (typeof IntersectionObserver === 'undefined' || !element) {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNear(true);
        observer.disconnect();
      },
      { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return near;
}

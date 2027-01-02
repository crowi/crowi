import { type RefObject, useLayoutEffect } from 'react';

/** Read by the Toaster, which lives in a layout above the screen that owns the bar. */
const BOTTOM_BAR_HEIGHT_VAR = '--crowi-bottom-bar-height';

/** A bottom offset that clears the current screen's bottom bar, if it has one. */
export function aboveBottomBar(offset: string): string {
  return `calc(${offset} + var(${BOTTOM_BAR_HEIGHT_VAR}, 0px))`;
}

/** Publishes the height of a screen's bottom bar while it is mounted, so the toasts stay clear of its buttons. */
export function useBottomBarHeight(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty(BOTTOM_BAR_HEIGHT_VAR, `${bar.offsetHeight}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty(BOTTOM_BAR_HEIGHT_VAR);
    };
  }, [ref]);
}

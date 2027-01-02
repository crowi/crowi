export type ReaderKeyAction = 'close' | 'next' | 'down' | 'up' | 'scroll' | 'unread' | 'openTab' | 'nextChange';

export interface ReaderKeyState {
  /** The event target is in a form control or an editable region. */
  editable: boolean;
  composing: boolean;
  modifier: boolean;
  /** A dialog or menu is open over the screen. */
  overlayOpen: boolean;
  focusInReader: boolean;
  pageOpen: boolean;
  shift: boolean;
  repeat: boolean;
  /** The event target is in a button, a link or a media player, which Space operates itself. */
  onControl: boolean;
}

/** What a key does on the reading screen, or `null` when it is left to the browser. */
export function readerKeyAction(key: string, state: ReaderKeyState): ReaderKeyAction | null {
  if (state.editable || state.composing || state.modifier || state.overlayOpen || !state.focusInReader) return null;
  switch (key) {
    case 'Escape':
      return state.pageOpen ? 'close' : null;
    case 'n':
      return 'next';
    case 'j':
      return 'down';
    case 'k':
      return state.pageOpen ? 'up' : null;
    case ' ':
      if (state.shift || state.onControl) return null;
      return state.pageOpen ? 'scroll' : 'next';
    case 'c':
      return state.pageOpen ? 'nextChange' : null;
    case 'm':
      return state.pageOpen && !state.repeat ? 'unread' : null;
    case 'v':
      return state.pageOpen && !state.repeat ? 'openTab' : null;
    default:
      return null;
  }
}

const isShown = (element: Element) => {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute('hidden')) return false;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
};

/** Radix overlays and the maximized artifact view alike: only the role is asked for. */
export const hasOpenOverlay = () => Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')).some(isShown);

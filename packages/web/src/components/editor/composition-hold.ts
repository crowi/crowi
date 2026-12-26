import type { Extension } from '@codemirror/state';
import { ViewPlugin } from '@codemirror/view';
import type { CollabInboundGate } from '@/lib/collab-inbound-gate';

/** A kana keyboard starts the next composition right after ending one, and CodeMirror needs a moment to settle. */
const RELEASE_DELAY_MS = 80;
/** A composition nobody has typed into for this long is committed, so remote changes never pile up unseen. */
const IDLE_COMPOSITION_MS = 15_000;

/** Commits the marked text. Blurring and refocusing the same element leaves the input method composing. */
export function commitComposition(content: HTMLElement): void {
  const sink = content.ownerDocument.createElement('input');
  sink.tabIndex = -1;
  sink.setAttribute('aria-hidden', 'true');
  // 16px keeps iOS from zooming to the field.
  sink.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
  // Next to the editor, so a dialog's focus trap around it does not pull focus back.
  content.parentElement?.appendChild(sink);
  sink.focus({ preventScroll: true });
  content.focus({ preventScroll: true });
  sink.remove();
}

/** Keeps remote document changes waiting while this editor is composing. */
export function collabCompositionHold(gate: CollabInboundGate): Extension {
  return ViewPlugin.define((view) => {
    const editor = {};
    const content = view.contentDOM;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const release = (delayMs: number) => {
      clearTimeout(idleTimer);
      gate.release(editor, delayMs);
    };
    const onComposing = () => {
      clearTimeout(idleTimer);
      gate.hold(editor);
      idleTimer = setTimeout(() => {
        commitComposition(content);
        release(RELEASE_DELAY_MS);
      }, IDLE_COMPOSITION_MS);
    };
    const onCompositionEnd = () => release(RELEASE_DELAY_MS);
    // In case a composition ends without saying so.
    const onInput = (event: Event) => {
      if (!(event as InputEvent).isComposing) release(RELEASE_DELAY_MS);
    };
    const onBlur = () => release(0);

    const listeners = [
      ['compositionstart', onComposing],
      ['compositionupdate', onComposing],
      ['compositionend', onCompositionEnd],
      ['input', onInput],
      ['blur', onBlur],
    ] as const;
    for (const [type, listener] of listeners) content.addEventListener(type, listener);

    return {
      destroy() {
        for (const [type, listener] of listeners) content.removeEventListener(type, listener);
        release(0);
      },
    };
  });
}

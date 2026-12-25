import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollabInboundGate } from '@/lib/collab-inbound-gate';
import { collabCompositionHold } from './composition-hold';

const update = () => ({ data: new Uint8Array([1, 112, 0, 2]).buffer }) as MessageEvent;

describe('collabCompositionHold', () => {
  let delivered: number;
  let gate: CollabInboundGate;
  let view: EditorView;

  const fire = (event: Event) => view.contentDOM.dispatchEvent(event);
  const compose = (type: 'compositionstart' | 'compositionupdate' | 'compositionend') => fire(new CompositionEvent(type));

  beforeEach(() => {
    vi.useFakeTimers();
    delivered = 0;
    gate = new CollabInboundGate(() => delivered++);
    view = new EditorView({ parent: document.body, state: EditorState.create({ extensions: [collabCompositionHold(gate)] }) });
    view.focus();
  });

  afterEach(() => {
    view.destroy();
    vi.useRealTimers();
  });

  const composeWithUpdateWaiting = () => {
    compose('compositionstart');
    gate.receive(update());
    expect(delivered).toBe(0);
  };

  it('releases 80 ms after the composition ends', () => {
    composeWithUpdateWaiting();
    compose('compositionend');
    vi.advanceTimersByTime(80);
    expect(delivered).toBe(1);
  });

  it('releases on blur', () => {
    composeWithUpdateWaiting();
    fire(new FocusEvent('blur'));
    vi.advanceTimersByTime(0);
    expect(delivered).toBe(1);
  });

  it('releases on input that is not part of a composition, and not on input that is', () => {
    composeWithUpdateWaiting();
    fire(new InputEvent('input', { isComposing: true }));
    vi.advanceTimersByTime(80);
    expect(delivered).toBe(0);
    fire(new InputEvent('input'));
    vi.advanceTimersByTime(80);
    expect(delivered).toBe(1);
  });

  it('releases when the editor is destroyed', () => {
    composeWithUpdateWaiting();
    view.destroy();
    vi.advanceTimersByTime(0);
    expect(delivered).toBe(1);
  });

  it('ends a composition left idle for 15 s, then releases', () => {
    composeWithUpdateWaiting();
    vi.advanceTimersByTime(10_000);
    compose('compositionupdate');
    vi.advanceTimersByTime(14_999);
    expect(delivered).toBe(0);
    const focused: Element[] = [];
    document.addEventListener('focusin', (event) => focused.push(event.target as Element), { once: true });
    vi.advanceTimersByTime(1);
    // Focus visited another field, which is what commits the marked text, and came back.
    expect(focused[0]?.tagName).toBe('INPUT');
    expect(document.activeElement).toBe(view.contentDOM);
    expect(document.querySelector('input')).toBeNull();
    vi.advanceTimersByTime(80);
    expect(delivered).toBe(1);
  });
});

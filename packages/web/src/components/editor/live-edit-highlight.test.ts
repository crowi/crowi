import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { CollabLiveEdit } from '@crowi/api-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { fitLabel, LIVE_EDIT_FADE_MS, LIVE_EDIT_HOLD_MS, LIVE_EDIT_RESOLVE_TIMEOUT_MS, liveEditHighlight } from './live-edit-highlight';

/**
 * The background, the line marks and the name tag of a write from outside the editor, on a real `yCollab` view. The
 * "server" document makes the change and the positions; the client receives its update as a provider would.
 */

const BODY = 'alpha\nbeta\ngamma\n';
const actor: CollabLiveEdit['actor'] = { user: { id: 'u1', username: 'alice', name: 'Alice', image: null }, toolName: 'Claude Code', via: 'pat' };

const rel = (text: Y.Text, index: number, assoc: number): unknown => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index, assoc));

function setup(options: { reduced?: boolean; updatesHeld?: () => boolean } = {}) {
  const server = new Y.Doc();
  const serverText = server.getText('content');
  serverText.insert(0, BODY);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
  const yText = client.getText('content');
  const awareness = new Awareness(client);
  const undoManager = new Y.UndoManager(yText);
  const highlight = liveEditHighlight(yText, { reducedMotion: () => options.reduced ?? false, updatesHeld: options.updatesHeld });
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({
    state: EditorState.create({ doc: yText.toString(), extensions: [yCollab(yText, awareness, { undoManager }), highlight.extension] }),
    parent,
  });
  let awarenessChanges = 0;
  awareness.on('change', () => {
    awarenessChanges += 1;
  });
  const deliver = () => Y.applyUpdate(client, Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)));

  /** Replace `find` with `replacement` on the server; the notice marks the replacement. */
  const replace = (find: string, replacement: string): CollabLiveEdit => {
    const at = serverText.toString().indexOf(find);
    server.transact(() => {
      serverText.delete(at, find.length);
      serverText.insert(at, replacement);
    });
    const end = rel(serverText, at + replacement.length, -1);
    return { kind: 'crowi:live-edit', actor, spans: [{ start: rel(serverText, at, 0), end }], last: end, total: 1 };
  };
  /** Delete `find` on the server; the notice is one point. */
  const remove = (find: string): CollabLiveEdit => {
    const at = serverText.toString().indexOf(find);
    serverText.delete(at, find.length);
    const point = rel(serverText, at, at < serverText.length ? 0 : -1);
    return { kind: 'crowi:live-edit', actor, spans: [{ start: point, end: point }], last: point, total: 1 };
  };

  const marked = () => [...view.contentDOM.querySelectorAll('.cm-live-edit-mark')].map((el) => el.textContent);
  /** The text of each marked line, without the name tag in it. */
  const markedLines = () =>
    [...view.contentDOM.querySelectorAll('.cm-live-edit-line')].map((el) => {
      const line = el.cloneNode(true) as HTMLElement;
      for (const tag of line.querySelectorAll('.cm-live-edit-label')) tag.remove();
      return line.textContent;
    });
  const fading = () => view.contentDOM.querySelectorAll('.cm-live-edit-fading').length;
  const label = () => view.contentDOM.querySelector('.cm-live-edit-label');
  const show = (change: CollabLiveEdit, reveal = false) => highlight.show({ change, label: 'Alice の Claude Code', reveal });

  return {
    server,
    client,
    yText,
    view,
    undoManager,
    deliver,
    replace,
    remove,
    marked,
    markedLines,
    label,
    fading,
    show,
    awarenessChanges: () => awarenessChanges,
  };
}

describe('liveEditHighlight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('colours the changed text, marks its line and names the writer, changing nothing of the document', () => {
    const s = setup();
    const change = s.replace('beta', 'BETA');
    s.deliver();
    s.view.dispatch({ selection: { anchor: 2, head: 4 } });
    const before = {
      doc: s.view.state.doc.toString(),
      selection: s.view.state.selection.toJSON(),
      undo: s.undoManager.undoStack.length,
      awareness: s.awarenessChanges(),
    };

    s.show(change);

    expect(s.marked()).toEqual(['BETA']);
    expect(s.markedLines()).toEqual(['BETA']);
    expect(s.label()?.textContent).toBe('Alice の Claude Code');
    expect(s.label()?.getAttribute('aria-hidden')).toBe('true');
    expect(s.label()?.getAttribute('data-placement')).toBe('right');
    expect({
      doc: s.view.state.doc.toString(),
      selection: s.view.state.selection.toJSON(),
      undo: s.undoManager.undoStack.length,
      awareness: s.awarenessChanges(),
    }).toEqual(before);
    expect(s.yText.toString()).toBe(before.doc);
  });

  it('keeps pointing at the same characters as the user types before, inside and after the change', () => {
    const s = setup();
    s.show(s.replace('beta', 'BETA'));
    s.deliver();
    s.view.dispatch({ changes: { from: 0, insert: 'typed\n' } });
    const at = s.view.state.doc.toString().indexOf('BETA');
    s.view.dispatch({
      changes: [
        { from: at, insert: '<' },
        { from: at + 4, insert: '>' },
      ],
    });
    expect(s.view.state.doc.toString()).toBe('typed\nalpha\n<BETA>\ngamma\n');
    expect(s.marked()).toEqual(['BETA']);
  });

  it('holds the colour, fades it, and is gone after 10 seconds', () => {
    const s = setup();
    s.deliver();
    s.show(s.replace('gamma', 'GAMMA'));
    s.deliver();
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS - 1);
    expect(s.fading()).toBe(0);
    vi.advanceTimersByTime(1);
    // The mark, the line and the name tag.
    expect(s.fading()).toBe(3);

    vi.advanceTimersByTime(LIVE_EDIT_FADE_MS - 1);
    expect(s.marked()).toEqual(['GAMMA']);
    vi.advanceTimersByTime(1);
    expect(s.marked()).toEqual([]);
    expect(s.label()).toBeNull();
  });

  it('leaves the elements on screen as they are while the user types, so typing never speeds the fade up', () => {
    const s = setup();
    s.show(s.replace('gamma', 'GAMMA'));
    s.deliver();
    const line = s.view.contentDOM.querySelector('.cm-live-edit-line') as HTMLElement;
    for (const phase of [LIVE_EDIT_HOLD_MS / 2, LIVE_EDIT_HOLD_MS / 2]) {
      const before = [line.className, line.getAttribute('style')];
      vi.advanceTimersByTime(phase - 100);
      s.view.dispatch({ changes: { from: 0, insert: 'x' } });
      expect([line.className, line.getAttribute('style')]).toEqual(before);
    }
    vi.advanceTimersByTime(200);
    const fading = [line.className, line.getAttribute('style')];
    expect(s.fading()).toBe(3);
    vi.advanceTimersByTime(500);
    s.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(line.isConnected).toBe(true);
    expect([line.className, line.getAttribute('style')]).toEqual(fading);
  });

  it('does not fade with reduced motion, and is still gone after 10 seconds', () => {
    const s = setup({ reduced: true });
    s.show(s.replace('alpha', 'ALPHA'));
    s.deliver();
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS + LIVE_EDIT_FADE_MS - 1);
    expect(s.marked()).toEqual(['ALPHA']);
    expect(s.fading()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(s.marked()).toEqual([]);
  });

  it('shows a notice that arrived before its update once the update arrives, deletions included', () => {
    const s = setup();
    s.show(s.replace('beta', 'BETA'));
    expect(s.marked()).toEqual([]);
    vi.advanceTimersByTime(LIVE_EDIT_RESOLVE_TIMEOUT_MS - 1);
    s.deliver();
    expect(s.marked()).toEqual(['BETA']);

    const d = setup();
    d.show(d.remove('beta\n'));
    d.deliver();
    expect(d.view.state.doc.toString()).toBe('alpha\ngamma\n');
    expect(d.marked()).toEqual([]);
    expect(d.markedLines()).toEqual(['gamma']);
  });

  it('stops waiting for an update that never comes', () => {
    const s = setup();
    s.show(s.replace('beta', 'BETA'));
    vi.advanceTimersByTime(LIVE_EDIT_RESOLVE_TIMEOUT_MS);
    s.deliver();
    expect(s.marked()).toEqual([]);
  });

  it('keeps waiting while an input method holds the updates back, however long the user composes', () => {
    let held = true;
    const t = setup({ updatesHeld: () => held });
    const change = t.replace('beta', 'BETA!');
    t.show(change);
    vi.advanceTimersByTime(LIVE_EDIT_RESOLVE_TIMEOUT_MS * 4 + 1);
    t.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(t.marked()).toEqual([]);

    held = false;
    t.deliver();
    expect(t.marked()).toEqual(['BETA!']);
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS + LIVE_EDIT_FADE_MS);
    expect(t.marked()).toEqual([]);
  });

  it('shows a deletion only once it is made, when an input method held it back', () => {
    let held = true;
    const t = setup({ updatesHeld: () => held });
    t.show(t.remove('beta\n'));
    expect(t.markedLines()).toEqual([]);
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS + LIVE_EDIT_FADE_MS);
    held = false;
    t.deliver();
    expect(t.markedLines()).toEqual(['gamma']);
  });

  it('stops waiting once the updates flow again and the one it needs is not among them', () => {
    let held = true;
    const t = setup({ updatesHeld: () => held });
    const change = t.replace('beta', 'BETA!');
    t.show(change);
    vi.advanceTimersByTime(LIVE_EDIT_RESOLVE_TIMEOUT_MS * 2);
    held = false;
    vi.advanceTimersByTime(LIVE_EDIT_RESOLVE_TIMEOUT_MS);
    t.deliver();
    expect(t.marked()).toEqual([]);
  });

  it('never shows positions of another document', () => {
    const s = setup();
    const other = setup();
    s.show(other.replace('beta', 'BETA'));
    other.deliver();
    s.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(s.marked()).toEqual([]);
    expect(s.label()).toBeNull();
  });

  it('shows a change again from the start, and scrolls only when asked to', () => {
    // jsdom has no layout; scrolling measures text ranges.
    const rects = { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() };
    for (const [name, value] of Object.entries(rects)) Object.defineProperty(Range.prototype, name, { configurable: true, value });
    const s = setup();
    s.deliver();
    const change = s.replace('beta', 'BETA');
    s.deliver();
    const dispatch = vi.spyOn(s.view, 'dispatch');
    const scrolls = () => dispatch.mock.calls.filter(([spec]) => JSON.stringify(spec).includes('"center"')).length;
    s.show(change);
    expect(scrolls()).toBe(0);
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS);
    s.show(change, true);
    expect(scrolls()).toBe(1);
    vi.advanceTimersByTime(LIVE_EDIT_HOLD_MS);
    expect(s.marked()).toEqual(['BETA']);
    expect(s.view.state.selection.main.head).toBe(0);
  });
});

describe('fitLabel', () => {
  const area = { min: 20, max: 300 };

  it('keeps a tag right of the line end when it fits', () => {
    expect(fitLabel({ ...area, at: 100, width: 150, placement: 'right' })).toEqual({ placement: 'right', left: null });
  });

  it('moves a tag that would run past the text area below the line', () => {
    expect(fitLabel({ ...area, at: 148, width: 150, placement: 'right' })).toEqual({ placement: 'below', left: null });
  });

  it('pulls a tag left when it would run past the edge even below the line, never past the left edge', () => {
    expect(fitLabel({ ...area, at: 250, width: 190, placement: 'right' })).toEqual({ placement: 'below', left: -140 });
    expect(fitLabel({ ...area, at: 250, width: 190, placement: 'below' })).toEqual({ placement: 'below', left: -140 });
    expect(fitLabel({ ...area, at: 250, width: 400, placement: 'below' })).toEqual({ placement: 'below', left: -230 });
  });
});

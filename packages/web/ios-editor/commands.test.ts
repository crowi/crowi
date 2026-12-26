import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Y from 'yjs';
import { type CommandName, commands } from './commands';

// jsdom has no layout, which CodeMirror measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

let view: EditorView | null = null;

const undoManager = { undo: vi.fn(), redo: vi.fn() };

function editor(doc: string, from = 0, to = from): EditorView {
  view = new EditorView({ parent: document.body, state: EditorState.create({ doc, selection: EditorSelection.range(from, to) }) });
  return view;
}

const run = (name: CommandName, target: EditorView) => commands[name](target, undoManager as unknown as Y.UndoManager);
const text = (target: EditorView) => target.state.doc.toString();

afterEach(() => {
  view?.destroy();
  view = null;
});

describe('commands', () => {
  it('cycles a heading from plain text to #### and back', () => {
    const target = editor('title', 5);
    const seen = [1, 2, 3, 4].map(() => {
      run('heading', target);
      return text(target);
    });

    expect(seen).toEqual(['## title', '### title', '#### title', 'title']);
  });

  it('replaces a list marker with a heading', () => {
    const target = editor('- item', 6);
    run('heading', target);

    expect(text(target)).toBe('## item');
  });

  it('toggles a bullet on every selected line', () => {
    const target = editor('one\n## two', 0, 10);
    run('bullet', target);
    expect(text(target)).toBe('- one\n- two');

    run('bullet', target);
    expect(text(target)).toBe('one\ntwo');
  });

  it('wraps the selection for bold and link', () => {
    const bold = editor('word', 0, 4);
    run('bold', bold);
    expect(text(bold)).toBe('**word**');
    expect(bold.state.selection.main).toMatchObject({ from: 2, to: 6 });
    bold.destroy();

    const link = editor('word', 0, 4);
    run('link', link);
    expect(text(link)).toBe('[word](https://)');
  });

  it('hands undo and redo to the undo manager, and done blurs', () => {
    const target = editor('x');
    target.focus();

    run('undo', target);
    run('redo', target);
    run('done', target);

    expect(undoManager.undo).toHaveBeenCalledOnce();
    expect(undoManager.redo).toHaveBeenCalledOnce();
    expect(target.hasFocus).toBe(false);
  });
});

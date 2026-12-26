/** The formatting actions behind the app's toolbar. */
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type * as Y from 'yjs';

const FORMAT = 'input.format';

/** Put `marker` in front of every selected line, or take it off when they all have it already. */
export function toggleLinePrefix(view: EditorView, marker: string, strip: RegExp): void {
  const { state } = view;
  const range = state.selection.main;
  const lines = [];
  for (let number = state.doc.lineAt(range.from).number; number <= state.doc.lineAt(range.to).number; number++) {
    lines.push(state.doc.line(number));
  }
  const remove = lines.every((line) => line.text.startsWith(marker));
  const changes = state.changes(
    lines.map((line) => {
      const current = strip.exec(line.text)?.[0] ?? '';
      return { from: line.from, to: line.from + current.length, insert: remove ? '' : marker };
    }),
  );
  view.dispatch({ changes, selection: state.selection.map(changes, 1), scrollIntoView: true, userEvent: FORMAT });
}

/** Plain text becomes `##`, then `###` and `####`, then plain text again. */
export function cycleHeading(view: EditorView): void {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const current = /^#{1,6} /.exec(line.text)?.[0] ?? '';
  const level = current.length === 0 ? 2 : current.length >= 5 ? 0 : current.length;
  const insert = level === 0 ? '' : `${'#'.repeat(level)} `;
  // A list marker makes way for the heading.
  const marker = current || (/^([-*+] |\d+\. )/.exec(line.text)?.[0] ?? '');
  const changes = view.state.changes({ from: line.from, to: line.from + marker.length, insert });
  view.dispatch({ changes, selection: view.state.selection.map(changes, 1), scrollIntoView: true, userEvent: FORMAT });
}

export function wrap(view: EditorView, before: string, after: string): void {
  const { from, to } = view.state.selection.main;
  view.dispatch({
    changes: [
      { from, insert: before },
      { from: to, insert: after },
    ],
    selection: EditorSelection.range(from + before.length, to + before.length),
    scrollIntoView: true,
    userEvent: FORMAT,
  });
}

export type CommandName = 'heading' | 'bullet' | 'bold' | 'link' | 'undo' | 'redo' | 'done';

export const commands: Record<CommandName, (view: EditorView, undoManager: Y.UndoManager) => void> = {
  heading: cycleHeading,
  bullet: (view) => toggleLinePrefix(view, '- ', /^(#{1,6} |[-*+] |\d+\. )?/),
  bold: (view) => wrap(view, '**', '**'),
  link: (view) => wrap(view, '[', '](https://)'),
  undo: (_view, undoManager) => void undoManager.undo(),
  redo: (_view, undoManager) => void undoManager.redo(),
  done: (view) => view.contentDOM.blur(),
};

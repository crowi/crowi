/**
 * Entry of the script the iOS app injects into its editor web view: CodeMirror bound to the page's Yjs document.
 * Toolbar, participants and Save are native and drive this through `window.crowiEditor`.
 */
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { editingKeymap, markdownBaseExtensions } from '../src/components/editor/base-extensions';
import { collabCompositionHold, commitComposition } from '../src/components/editor/composition-hold';
import { editorThemeExtension } from '../src/components/editor/dark-theme';
import { type CommandName, commands } from './commands';
import { tellNative } from './native';
import { CollabSession, type LiveDocument, type SaveResult, type SessionOptions } from './session';

export interface StartOptions extends SessionOptions {
  fontSize: number;
}

let view: EditorView | null = null;
let session: CollabSession | null = null;
let live: LiveDocument | null = null;
let locked = { readonly: false, replacing: false };
let fontSize = 17;

const editable = new Compartment();
const theme = new Compartment();
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

const isReadonly = () => locked.readonly || locked.replacing;

function editableExtension() {
  return [EditorState.readOnly.of(isReadonly()), EditorView.editable.of(!isReadonly())];
}

function themeExtension() {
  return [
    EditorView.theme({
      '&': { height: '100%', fontSize: `${fontSize}px` },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { fontFamily: 'ui-monospace, Menlo, monospace', lineHeight: '1.5', overflow: 'auto', overscrollBehavior: 'contain' },
      '.cm-content': { padding: '12px 0 24px' },
      '.cm-line': { padding: '0 16px' },
    }),
    editorThemeExtension(darkQuery.matches ? 'dark' : 'light'),
  ];
}

function reconfigureTheme(): void {
  view?.dispatch({ effects: theme.reconfigure(themeExtension()) });
}

function bind(next: LiveDocument): void {
  // A replaced document keeps the reader's place, as far as the new text allows.
  const previous = view ? { anchor: view.state.selection.main.anchor, top: view.scrollDOM.scrollTop } : null;
  view?.destroy();
  live = next;
  const doc = next.text.toString();
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: previous ? EditorSelection.cursor(Math.min(previous.anchor, doc.length)) : undefined,
      extensions: [
        ...markdownBaseExtensions(),
        keymap.of(yUndoManagerKeymap),
        editingKeymap({ disableHistory: true }),
        yCollab(next.text, next.awareness, { undoManager: next.undoManager }),
        collabCompositionHold(next.gate),
        editable.of(editableExtension()),
        theme.of(themeExtension()),
        EditorView.contentAttributes.of({ 'aria-label': 'Page body' }),
        // The system's undo (shake, three-finger swipe, the edit menu) must undo only this person's edits.
        EditorView.domEventHandlers({
          beforeinput: (event) => {
            if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
            event.preventDefault();
            if (isReadonly()) return true;
            if (event.inputType === 'historyUndo') next.undoManager.undo();
            else next.undoManager.redo();
            return true;
          },
        }),
      ],
    }),
  });
  if (previous) view.scrollDOM.scrollTop = previous.top;
  tellNative({ type: 'ready', length: doc.length });
}

const crowiEditor = {
  start(options: StartOptions): void {
    if (session) return;
    fontSize = options.fontSize;
    session = new CollabSession(options, {
      onReady: bind,
      onReadonly: (next) => {
        locked = next;
        view?.dispatch({ effects: editable.reconfigure(editableExtension()) });
      },
    });
  },
  command(name: string): void {
    if (!view || !live || !Object.hasOwn(commands, name) || (isReadonly() && name !== 'done')) return;
    commands[name as CommandName](view, live.undoManager);
    if (name !== 'done') view.focus();
  },
  save(): Promise<SaveResult> {
    if (view?.composing) commitComposition(view.contentDOM);
    return session?.save() ?? Promise.resolve({ ok: false, code: 'NOT_READY' });
  },
  reconnect(): void {
    session?.reconnect();
  },
  setFontSize(next: number): void {
    if (!Number.isFinite(next) || next <= 0) return;
    fontSize = next;
    reconfigureTheme();
  },
  stopEditing(): void {
    session?.stopEditing();
  },
};

darkQuery.addEventListener('change', reconfigureTheme);

// The keyboard resizes the web view; keep the line being written on screen.
window.addEventListener('resize', () => {
  if (view?.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'nearest', yMargin: 24 }) });
});

window.addEventListener('error', (event) => tellNative({ type: 'error', message: String(event.message) }));
window.addEventListener('unhandledrejection', (event) => tellNative({ type: 'error', message: String(event.reason) }));

(window as unknown as { crowiEditor: typeof crowiEditor }).crowiEditor = crowiEditor;
tellNative({ type: 'loaded' });

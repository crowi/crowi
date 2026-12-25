import { defaultKeymap, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { listKeymap } from './list-keymap';

/**
 * The parts of the Markdown editor that touch neither the network nor React, shared with the script the iOS app
 * injects into its editor (`packages/web/ios-editor`), so keep the imports of this file to CodeMirror and `list-keymap`.
 */
export function markdownBaseExtensions(): Extension[] {
  return [
    // `addKeymap: false` opts out of the upstream `markdownKeymap` (markup-aware Backspace and a `Prec.high` Enter that
    // would shadow `listKeymap`'s tight continuation). Backspace then falls through to `defaultKeymap`'s plain,
    // readonly-guarded delete, which does not strip a list marker or a blockquote's `> `.
    markdown({ addKeymap: false }),
    syntaxHighlighting(defaultHighlightStyle),
    // A wiki editor is prose-first: soft wrap reads far better than a horizontal scroll, especially on mobile.
    EditorView.lineWrapping,
  ];
}

/**
 * `disableHistory` is for editors where Yjs's `UndoManager` owns undo. `listKeymap` comes first so its Enter / Tab win
 * over `defaultKeymap`'s; each returns `false` outside a list, which keeps the default focus-moving Tab.
 */
export function editingKeymap({ disableHistory }: { disableHistory: boolean }): Extension {
  return keymap.of([...listKeymap, ...defaultKeymap, ...(disableHistory ? [] : historyKeymap)]);
}

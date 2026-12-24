import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, type EditorStateConfig } from '@codemirror/state';

/**
 * `EditorState.create` with the whole document parsed. CodeMirror gives the
 * parse inside `create` 20ms, which a loaded machine overruns, and
 * `ensureSyntaxTree` only advances the parser: `syntaxTree(state)` keeps
 * answering with the cut-short tree until the next transaction picks it up.
 */
export function parsedState(config: EditorStateConfig): EditorState {
  const state = EditorState.create(config);
  ensureSyntaxTree(state, state.doc.length, 5_000);
  return state.update({}).state;
}

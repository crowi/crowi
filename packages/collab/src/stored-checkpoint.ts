import * as Y from 'yjs';
import { evaluateAntiShrink } from './yjs-anti-shrink';
import { CONTENT_FIELD } from './yjs-doc';

/**
 * What a page's stored checkpoint is good for.
 *
 *   - `none`: there is none.
 *   - `usable`: it is the page's lineage. `chars` is the length of its text.
 *   - `abandoned`: it cannot be decoded, or it is empty while the page has a body, which is how a document that was
 *     never filled looks. Its lineage ends here: a document is built from the body instead.
 */
export type StoredCheckpoint =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'usable'; chars: number }>
  | Readonly<{ kind: 'abandoned'; reason: 'page-body-replaced' | 'yjs-state-corruption' }>;

/**
 * The one judgement of a stored checkpoint. A load, a save and a checkpoint must come to the same one: a lineage that
 * one of them left and another went on with would bring the page's text back twice, or take it away. `readBody` is asked
 * for the canonical body only when the checkpoint is empty.
 */
export async function judgeStoredCheckpoint(state: Uint8Array | null, readBody: () => Promise<string | null>): Promise<StoredCheckpoint> {
  if (!state || state.length === 0) return { kind: 'none' };
  const probe = new Y.Doc();
  try {
    try {
      Y.applyUpdate(probe, state);
    } catch {
      return { kind: 'abandoned', reason: 'yjs-state-corruption' };
    }
    const chars = probe.getText(CONTENT_FIELD).length;
    if (chars === 0 && !evaluateAntiShrink({ candidate: probe, baselineBody: await readBody() }).ok) return { kind: 'abandoned', reason: 'page-body-replaced' };
    return { kind: 'usable', chars };
  } finally {
    probe.destroy();
  }
}

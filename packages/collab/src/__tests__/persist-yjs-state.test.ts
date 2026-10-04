import * as Y from 'yjs';
import type { CollabCheckpointAttempt, CollabPersistencePort } from '../models';
import { persistYjsState } from '../persist-yjs-state';
import { CONTENT_FIELD } from '../yjs-doc';

/**
 * D-6: the checkpoint chokepoint keeps the desync guard and hands the encoded candidate to the port's compare-and-set,
 * which is the only writer. A reject or a miss writes nothing; a thrown outcome propagates for the caller to treat as
 * unknown (no cleanup).
 */

const attempt = Object.freeze({}) as CollabCheckpointAttempt;

const docWith = (text: string): Y.Doc => {
  const doc = new Y.Doc();
  if (text) doc.getText(CONTENT_FIELD).insert(0, text);
  return doc;
};

function makePort(result: 'accepted' | 'cas-miss' | 'throw'): Pick<CollabPersistencePort, 'commitCheckpoint'> & { commits: Uint8Array[] } {
  const commits: Uint8Array[] = [];
  return {
    commits,
    async commitCheckpoint(_attempt, bytes) {
      commits.push(bytes);
      if (result === 'throw') throw new Error('outcome unknown');
      return result === 'accepted' ? { kind: 'accepted' } : { kind: 'skipped', reason: 'cas-miss' };
    },
  };
}

describe('persistYjsState', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  test('a non-empty candidate is committed as its full encoded state', async () => {
    const port = makePort('accepted');
    const doc = docWith('hello');
    const result = await persistYjsState(port, { pageId: 'p', attempt, document: doc, baselineBody: 'old body', origin: 'store' });
    expect(result.ok).toBe(true);
    expect(port.commits).toHaveLength(1);
    const decoded = new Y.Doc();
    Y.applyUpdate(decoded, port.commits[0]);
    expect(decoded.getText(CONTENT_FIELD).toString()).toBe('hello');
  });

  test('an empty automatic candidate over a non-empty baseline is never committed', async () => {
    const port = makePort('accepted');
    const result = await persistYjsState(port, { pageId: 'p', attempt, document: docWith(''), baselineBody: 'real content', origin: 'count' });
    expect(result).toMatchObject({ ok: false, reason: 'anti-shrink' });
    expect(port.commits).toHaveLength(0);
  });

  test('the checkpoint a save opened may persist an empty document', async () => {
    const port = makePort('accepted');
    const result = await persistYjsState(port, {
      pageId: 'p',
      attempt,
      document: docWith(''),
      baselineBody: 'real content',
      allowShrink: true,
      origin: 'save',
    });
    expect(result.ok).toBe(true);
    expect(port.commits).toHaveLength(1);
  });

  test('a compare-and-set miss is reported without retrying here', async () => {
    const port = makePort('cas-miss');
    const result = await persistYjsState(port, { pageId: 'p', attempt, document: docWith('x'), baselineBody: null, origin: 'store' });
    expect(result).toEqual({ ok: false, reason: 'cas-miss' });
  });

  test('an outcome nobody could judge propagates', async () => {
    const port = makePort('throw');
    await expect(persistYjsState(port, { pageId: 'p', attempt, document: docWith('x'), baselineBody: null, origin: 'store' })).rejects.toThrow(
      'outcome unknown',
    );
  });
});

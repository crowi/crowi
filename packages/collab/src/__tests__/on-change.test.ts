import type { onChangePayload } from '@hocuspocus/server';
import * as Y from 'yjs';
import type { Compactor } from '../compaction';
import { createDocEpochStore } from '../doc-epoch';
import { createOnChange } from '../hooks/on-change';
import type { CollabJournalAppend, CollabPersistencePort } from '../models';

/**
 * D-3: `onChange` journals every applied update under the epoch of the document object it was applied to — never a
 * shared per-page value, never a connection's decision, and never refused after the fact.
 */

function makePersistence(): Pick<CollabPersistencePort, 'appendJournal' | 'countJournal'> & { rows: CollabJournalAppend[]; count: number } {
  const rows: CollabJournalAppend[] = [];
  return {
    rows,
    count: 0,
    async appendJournal(row) {
      rows.push(row);
    },
    async countJournal() {
      return this.count;
    },
  };
}

const payload = (document: Y.Doc, extra: Record<string, unknown> = {}) =>
  ({ documentName: 'page-1', document, update: new Uint8Array([1, 2, 3]), context: {}, ...extra }) as unknown as onChangePayload;

describe('createOnChange — document-fixed epoch journal', () => {
  test('stamps the row with the epoch of the document the update was applied to', async () => {
    const docEpochs = createDocEpochStore();
    const persistence = makePersistence();
    const compactor: Pick<Compactor, 'compactDocument'> = { compactDocument: jest.fn() };
    const onChange = createOnChange({ persistence, compactor, docEpochs });
    const doc = new Y.Doc();
    docEpochs.bindDocument(doc, 4);
    await onChange(payload(doc));
    expect(persistence.rows).toHaveLength(1);
    expect(persistence.rows[0]).toMatchObject({ pageId: 'page-1', collabLifecycleVersion: 4 });
  });

  test('an older document keeps its own epoch after the shared per-page epoch moved on (no re-tagging, no refusal)', async () => {
    const docEpochs = createDocEpochStore();
    const persistence = makePersistence();
    const onChange = createOnChange({ persistence, compactor: { compactDocument: jest.fn() }, docEpochs });
    const oldDoc = new Y.Doc();
    docEpochs.bindDocument(oldDoc, 2);
    const newDoc = new Y.Doc();
    docEpochs.bindDocument(newDoc, 3);
    docEpochs.set('page-1', 3);
    await onChange(payload(oldDoc, { context: { epoch: 3, readonly: true } }));
    await onChange(payload(newDoc));
    expect(persistence.rows.map((row) => row.collabLifecycleVersion)).toEqual([2, 3]);
  });

  test('a document bound once keeps its first epoch', async () => {
    const docEpochs = createDocEpochStore();
    const doc = new Y.Doc();
    docEpochs.bindDocument(doc, 1);
    docEpochs.bindDocument(doc, 7);
    expect(docEpochs.documentEpoch(doc)).toBe(1);
  });

  test('an update with no client connection (Redis or server origin) is journalled the same way', async () => {
    const docEpochs = createDocEpochStore();
    const persistence = makePersistence();
    const onChange = createOnChange({ persistence, compactor: { compactDocument: jest.fn() }, docEpochs });
    const doc = new Y.Doc();
    docEpochs.bindDocument(doc, 0);
    await onChange(payload(doc, { connection: undefined, context: {} }));
    expect(persistence.rows).toHaveLength(1);
  });

  test('a document no load recorded is not journalled', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = makePersistence();
    const onChange = createOnChange({ persistence, compactor: { compactDocument: jest.fn() }, docEpochs: createDocEpochStore() });
    await onChange(payload(new Y.Doc()));
    expect(persistence.rows).toHaveLength(0);
    warnSpy.mockRestore();
  });

  test('the count trigger hands the compactor the same document and epoch', async () => {
    const docEpochs = createDocEpochStore();
    const persistence = makePersistence();
    persistence.count = 150;
    const compactDocument = jest.fn().mockResolvedValue(null);
    const onChange = createOnChange({ persistence, compactor: { compactDocument }, docEpochs });
    const doc = new Y.Doc();
    docEpochs.bindDocument(doc, 5);
    for (let i = 0; i < 10; i++) await onChange(payload(doc));
    expect(compactDocument).toHaveBeenCalledTimes(1);
    expect(compactDocument).toHaveBeenCalledWith('page-1', doc, 5);
  });
});

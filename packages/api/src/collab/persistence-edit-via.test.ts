import { Types } from 'mongoose';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as Y from 'yjs';
import { createCollabPersistenceAdapter } from './persistence';

/** What a collab save records about how it was written, and what the next live write reads back of it. */
describe('collab persistence adapter: editVia and liveWriteBase', () => {
  let user: { _id: Types.ObjectId };

  beforeAll(async () => {
    user = await makeUser(crowi);
  });

  const seedPage = async () => {
    const pageId = newId();
    const revisionId = newId();
    const path = `/collab-edit-via/${pageId.toHexString()}`;
    await collectionOf('revisions').insertOne({
      _id: revisionId,
      page: pageId,
      path,
      body: 'base',
      format: 'markdown',
      author: user._id,
      createdAt: new Date(),
    });
    await collectionOf('pages').insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      creator: user._id,
      grantedUsers: [],
      redirectTo: null,
      revision: revisionId,
      currentRevision: revisionId,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
    });
    return { pageId: pageId.toHexString(), revisionId: revisionId.toHexString() };
  };

  const save = async (extra: { editVia?: 'pat'; liveWriteBase?: string }) => {
    const port = createCollabPersistenceAdapter(crowi);
    const { pageId, revisionId } = await seedPage();
    const document = new Y.Doc();
    document.getText('content').insert(0, 'saved');
    const bytes = Y.encodeStateAsUpdate(document);
    const begun = await port.beginSave({ pageId, userId: user._id.toHexString(), snapshot: { body: 'saved', bytes, docBase: revisionId, epoch: 0 } });
    if (begun.kind !== 'ok') throw new Error(`begin ${begun.code}`);
    const checkpoint = await port.beginSaveCheckpoint(begun.attempt);
    if (checkpoint.kind !== 'ok') throw new Error(`checkpoint ${checkpoint.kind}`);
    expect(await port.commitCheckpoint(checkpoint.attempt, bytes)).toEqual({ kind: 'accepted' });
    const prepared = await port.prepareRevision(begun.attempt, { contributors: [], ...extra });
    if (prepared.kind !== 'ok') throw new Error(`prepare ${prepared.code}`);
    const outcome = await port.commitPointer(begun.attempt, prepared.prepared);
    if (outcome.kind !== 'accepted') throw new Error(`commit ${outcome.kind}`);
    const page = await port.readPage(pageId);
    if (!page) throw new Error('no page');
    const row = await collectionOf('revisions').findOne({ _id: new Types.ObjectId(outcome.committed.revisionId) });
    return { row, canonical: await port.readCanonicalRevision(page) };
  };

  it('keeps what the save was given, and reads it back with the canonical revision', async () => {
    const { row, canonical } = await save({ editVia: 'pat', liveWriteBase: 'sent' });
    expect(row).toMatchObject({ body: 'saved', editVia: 'pat', liveWriteBase: 'sent' });
    expect(canonical).toMatchObject({ body: 'saved', editVia: 'pat', liveWriteBase: 'sent', savedBy: user._id.toHexString() });
  });

  it('leaves both unset on a save that gave neither', async () => {
    const { row, canonical } = await save({});
    expect(row).not.toHaveProperty('editVia');
    expect(row).not.toHaveProperty('liveWriteBase');
    expect(canonical).not.toHaveProperty('editVia');
    expect(canonical).not.toHaveProperty('liveWriteBase');
  });
});

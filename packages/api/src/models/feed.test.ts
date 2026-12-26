import mongoose, { Types } from 'mongoose';

import { crowi } from 'src/test/setup';

import { ensurePageIndexes } from './page';
import models from './index';

const keysOf = async (collection: string) => (await mongoose.connection.collection(collection).indexes()).map((index) => JSON.stringify(index.key));

describe('Feed model', () => {
  it('is in the registry and stores one definition document with timestamps', async () => {
    expect(Object.keys(models)).toContain('Feed');
    const Feed = crowi.model('Feed');
    const definition = { schemaVersion: 1 as const, match: [{ field: 'depth' as const, max: 2 }], sort: { by: 'updatedAt' as const, dir: 'desc' as const } };
    const feed = await Feed.create({ ownerId: new Types.ObjectId(), name: 'n', visibility: 'private', definition });

    const stored = await mongoose.connection.collection('feeds').findOne({ _id: feed._id });
    expect(stored).toMatchObject({ name: 'n', description: null, visibility: 'private', definition, version: 0 });
    expect(stored?.createdAt).toBeInstanceOf(Date);
    expect(stored?.updatedAt).toBeInstanceOf(Date);
  });

  it('has the owner and visibility indexes', async () => {
    await crowi.model('Feed').init();
    expect(await keysOf('feeds')).toEqual(
      expect.arrayContaining([JSON.stringify({ ownerId: 1, updatedAt: -1 }), JSON.stringify({ visibility: 1, updatedAt: -1 })]),
    );
  });

  it('builds both Page update-time indexes, keeping the single-field one', async () => {
    await ensurePageIndexes(crowi);
    expect(await keysOf('pages')).toEqual(expect.arrayContaining([JSON.stringify({ updatedAt: -1 }), JSON.stringify({ updatedAt: -1, _id: -1 })]));
  });
});

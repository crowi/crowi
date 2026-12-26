import { Types } from 'mongoose';

import { captureQueries } from 'src/test/authorization-fixtures';
import { describeFeedRepositoryContract } from 'src/test/feed-repository-contract';
import { crowi } from 'src/test/setup';

import { createMongooseFeedRepository } from './feed-repository';

describeFeedRepositoryContract('mongoose', {
  repository: () => createMongooseFeedRepository(crowi.model('Feed')),
  newUserId: () => new Types.ObjectId().toHexString(),
  clear: async () => {
    await crowi.model('Feed').deleteMany({});
  },
});

it('lists without reading definition from the database', async () => {
  const repository = createMongooseFeedRepository(crowi.model('Feed'));
  const capture = captureQueries();
  try {
    await repository.listVisible({ actorId: new Types.ObjectId().toHexString(), scope: 'all', limit: 10, roleIds: [] });
  } finally {
    capture.restore();
  }
  expect(capture.records).toEqual([expect.objectContaining({ model: 'Feed', op: 'find', fields: { definition: 0 } })]);
});

it('reads a row written without a version as version 0, and the first update makes it 1', async () => {
  const repository = createMongooseFeedRepository(crowi.model('Feed'));
  const owner = new Types.ObjectId();
  const _id = new Types.ObjectId();
  const at = new Date('2026-01-01T00:00:00Z');
  const definition = { schemaVersion: 1, match: [{ field: 'depth', max: 2 }], sort: { by: 'updatedAt', dir: 'desc' } };
  await crowi.model('Feed').collection.insertOne({ _id, ownerId: owner, name: 'old', visibility: 'private', definition, createdAt: at, updatedAt: at });

  const id = _id.toHexString();
  expect(await repository.findById(id)).toMatchObject({ version: 0 });
  const update = (expectedVersion: number) => repository.updateByOwner(id, owner.toHexString(), { name: 'new' }, { expectedVersion });
  expect(await update(1)).toMatchObject({ kind: 'conflict', record: { name: 'old', version: 0 } });
  expect(await update(0)).toMatchObject({ kind: 'updated', record: { version: 1 } });
  expect(await update(0)).toMatchObject({ kind: 'conflict', record: { version: 1 } });
});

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

it('reads rows written without sharedWith as shared with nobody, and lists shared feeds by scope', async () => {
  const feeds = crowi.model('Feed');
  const repository = createMongooseFeedRepository(feeds);
  await feeds.deleteMany({});
  const actor = new Types.ObjectId();
  const other = new Types.ObjectId();
  const role = new Types.ObjectId();
  const at = new Date('2026-01-01T00:00:00Z');
  const definition = { schemaVersion: 1, match: [{ field: 'depth', max: 2 }], sort: { by: 'updatedAt', dir: 'desc' } };
  const insert = async (name: string, ownerId: Types.ObjectId, visibility: string, sharedWith?: Record<string, Types.ObjectId[]>) => {
    const _id = new Types.ObjectId();
    await feeds.collection.insertOne({ _id, ownerId, name, visibility, definition, createdAt: at, updatedAt: at, ...(sharedWith ? { sharedWith } : {}) });
    return _id.toHexString();
  };
  const old = [await insert('mine-private', actor, 'private'), await insert('their-workspace', other, 'workspace')];
  await insert('their-private', other, 'private');
  await insert('mine-restricted', actor, 'restricted', { userIds: [other], roleIds: [] });
  await insert('to-me', other, 'restricted', { userIds: [actor], roleIds: [] });
  await insert('to-my-role', other, 'restricted', { userIds: [], roleIds: [role] });
  await insert('to-others', other, 'restricted', { userIds: [other], roleIds: [] });

  for (const id of old) {
    expect((await repository.findById(id))?.sharedWith).toEqual({ userIds: [], roleIds: [] });
  }
  const list = async (scope: 'mine' | 'shared' | 'all') =>
    (await repository.listVisible({ actorId: actor.toHexString(), scope, limit: 20, roleIds: [role.toHexString()] })).rows.map((row) => row.name).sort();
  expect(await list('mine')).toEqual(['mine-private', 'mine-restricted']);
  expect(await list('shared')).toEqual(['mine-restricted', 'their-workspace', 'to-me', 'to-my-role']);
  expect(await list('all')).toEqual(['mine-private', 'mine-restricted', 'their-workspace', 'to-me', 'to-my-role']);
});

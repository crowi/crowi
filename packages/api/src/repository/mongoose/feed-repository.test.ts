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
    await repository.listVisible({ actorId: new Types.ObjectId().toHexString(), scope: 'all', limit: 10 });
  } finally {
    capture.restore();
  }
  expect(capture.records).toEqual([expect.objectContaining({ model: 'Feed', op: 'find', fields: { definition: 0 } })]);
});

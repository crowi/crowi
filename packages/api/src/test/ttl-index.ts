import type { Model } from 'mongoose';

import { crowi } from './setup';

/**
 * Takes the TTL index off a model's collection for the duration of the calling `describe`.
 *
 * MongoDB's TTL monitor runs every 60 seconds and deletes any row already past its expiry, so a test that stores an
 * expired row and needs it to still be there loses it whenever a pass falls in between. Call this from inside a
 * `describe`: at the top level of a file its `afterAll` would run after `setup.ts` has closed the connection.
 *
 * The index is put back afterwards because the database is shared by every file the worker runs (`worker-db.js`), and
 * one with a missing index is dropped and rebuilt before the next file.
 */
export const suspendTtlIndex = (modelName: Parameters<typeof crowi.model>[0]): void => {
  const collection = () => (crowi.model(modelName) as unknown as Model<unknown>).collection;
  let restore: (() => Promise<unknown>) | undefined;

  beforeAll(async () => {
    const ttl = (await collection().indexes()).find((index) => index.expireAfterSeconds !== undefined);
    if (!ttl?.name) throw new Error(`suspendTtlIndex: ${String(modelName)} has no TTL index`);
    const { key, ...options } = ttl;
    restore = () => collection().createIndex(key, options);
    await collection().dropIndex(ttl.name);
  });

  afterAll(async () => {
    await restore?.();
  });
};

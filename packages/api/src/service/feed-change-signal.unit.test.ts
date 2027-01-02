import type Crowi from 'src/crowi';
import { channelForUser } from 'src/notifications/channel';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';

import { createFeedChangeSignal } from './feed-change-signal';

const fakeCrowi = (redis: unknown) => {
  const sideEffects: Promise<unknown>[] = [];
  const crowi = {
    redis,
    getBaseUrl: () => 'https://feed-signal.example.com',
    getEnv: () => ({}),
    trackSideEffect: (work: Promise<unknown>) => sideEffects.push(work),
  } as unknown as Crowi;
  return { crowi, sideEffects };
};

describe('feed change signal', () => {
  const input = { ownerId: 'owner-1', feedId: 'feed-1' };

  it('does nothing without Redis', () => {
    const { crowi, sideEffects } = fakeCrowi(null);
    createFeedChangeSignal(crowi)(input);
    expect(sideEffects).toHaveLength(0);
  });

  it("publishes the id only, on the owner's notifications channel", async () => {
    const publish = jest.fn(async () => 1);
    const { crowi, sideEffects } = fakeCrowi({ publish });
    createFeedChangeSignal(crowi)(input);
    await Promise.all(sideEffects);
    expect(publish.mock.calls).toEqual([[channelForUser('owner-1', resolveRedisKeyspace(crowi)), JSON.stringify({ type: 'feed-changed', feedId: 'feed-1' })]]);
  });

  it('swallows a failed publish', async () => {
    const { crowi, sideEffects } = fakeCrowi({
      publish: async () => {
        throw new Error('down');
      },
    });
    createFeedChangeSignal(crowi)(input);
    await expect(Promise.all(sideEffects)).resolves.toEqual([undefined]);
  });
});

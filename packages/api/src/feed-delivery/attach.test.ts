import type { FeedDeliveryServices } from 'src/service/feed-delivery';
import Crowi from 'src/crowi';
import { crowi } from 'src/test/setup';

import { attachFeedDelivery } from './attach';

const deferred = () => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const fake = (tick: FeedDeliveryServices['tick']) => ({ tick: jest.fn(tick) });

describe('attachFeedDelivery', () => {
  it('ticks the services the app composed', async () => {
    expect(crowi.feedDeliveryServices).not.toBeNull();
    const tick = jest.spyOn(crowi.feedDeliveryServices as FeedDeliveryServices, 'tick');
    const attached = await attachFeedDelivery(crowi);
    await expect(attached.tick()).resolves.toBeUndefined();
    await expect(tick.mock.results[0].value).resolves.toEqual({ feedScanCursor: null });
    tick.mockRestore();
    await attached.shutdown();
  });

  it('carries the scan cursor, never overlaps and swallows a failing tick', async () => {
    const gate = deferred();
    const services = fake(async () => {
      await gate.promise;
      return { feedScanCursor: 'next' };
    });
    const attached = await attachFeedDelivery(crowi, { services });
    const first = attached.tick();
    await attached.tick();
    expect(services.tick).toHaveBeenCalledTimes(1);
    gate.release();
    await first;
    services.tick.mockRejectedValueOnce(new Error('db down'));
    await expect(attached.tick()).resolves.toBeUndefined();
    expect(services.tick.mock.calls[1][0].feedScanCursor).toBe('next');
    await attached.shutdown();
  });

  it('stops claiming on shutdown, waits a bounded time and is idempotent', async () => {
    let stopping: (() => boolean) | undefined;
    const services = fake(async ({ isStopping }) => {
      stopping = isStopping;
      await new Promise<never>(() => {});
      return { feedScanCursor: null };
    });
    const attached = await attachFeedDelivery(crowi, { services, shutdownWaitMs: 20 });
    void attached.tick();
    expect(stopping?.()).toBe(false);
    await attached.shutdown();
    await attached.shutdown();
    expect(stopping?.()).toBe(true);
    await attached.tick();
    expect(services.tick).toHaveBeenCalledTimes(1);
  });

  it('is stopped by the CLI and test teardown before the database connection closes', async () => {
    const clear = jest.spyOn(global, 'clearInterval');
    const attached = await attachFeedDelivery(crowi, { services: fake(async () => ({ feedScanCursor: null })) });
    const shutdown = jest.spyOn(attached, 'shutdown');
    const disconnect = jest.fn(async () => undefined);
    const owner = { redis: null, mongoose: { disconnect }, feedDeliveryAttachment: attached };
    await Crowi.prototype.teardownForCli.call(owner as unknown as Crowi);

    expect(owner.feedDeliveryAttachment).toBeNull();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(disconnect.mock.invocationCallOrder[0]);
    clear.mockRestore();
  });
});

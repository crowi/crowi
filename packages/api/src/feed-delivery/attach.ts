/**
 * Runs the feed delivery tick on a timer in the api process. The delivery services are composed by `buildHonoApp` (the
 * composition root, which alone may build the Mongoose repositories) and read from `crowi` at each tick.
 */
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { FEED_DELIVERY_POLL_MS, FEED_DELIVERY_SHUTDOWN_WAIT_MS } from 'src/service/feed-delivery-constants';
import type { FeedDeliveryServices } from 'src/service/feed-delivery';

const debug = Debug('crowi:feed-delivery:attach');

export type FeedDeliverySchedulerDeps = Readonly<{
  pollMs?: number;
  shutdownWaitMs?: number;
  /** Replaces the delivery services, so a test can drive the timer alone. */
  services?: FeedDeliveryServices;
}>;

export type AttachedFeedDelivery = Readonly<{
  /** Runs one tick now; does nothing while one is running or after `shutdown`. */
  tick: () => Promise<void>;
  /** Stops the timer and waits a short while for the running tick. Idempotent. */
  shutdown: () => Promise<void>;
}>;

export const startFeedDeliveryScheduler = (crowi: Crowi, deps: FeedDeliverySchedulerDeps = {}): AttachedFeedDelivery => {
  const abort = new AbortController();
  let feedScanCursor: string | null = null;
  let running: Promise<void> | null = null;

  const tick = (): Promise<void> => {
    if (abort.signal.aborted || running) return Promise.resolve();
    running = (async () => {
      try {
        const services = deps.services ?? crowi.feedDeliveryServices;
        // Not composed yet: the HTTP app is built after the boot steps.
        if (!services) return;
        ({ feedScanCursor } = await services.tick({ feedScanCursor, isStopping: () => abort.signal.aborted }));
      } catch {
        // The error can quote a query; the next tick retries.
        debug('tick failed');
      }
    })().finally(() => {
      running = null;
    });
    return running;
  };

  const timer = setInterval(() => void tick(), deps.pollMs ?? FEED_DELIVERY_POLL_MS);
  timer.unref();

  return {
    tick,
    shutdown: async () => {
      clearInterval(timer);
      abort.abort();
      if (!running) return;
      let wait: NodeJS.Timeout | undefined;
      const expired = new Promise<void>((resolve) => {
        wait = setTimeout(resolve, deps.shutdownWaitMs ?? FEED_DELIVERY_SHUTDOWN_WAIT_MS);
      });
      await Promise.race([running, expired]);
      clearTimeout(wait);
    },
  };
};

export const attachFeedDelivery = async (crowi: Crowi, deps: FeedDeliverySchedulerDeps = {}): Promise<AttachedFeedDelivery> =>
  startFeedDeliveryScheduler(crowi, deps);

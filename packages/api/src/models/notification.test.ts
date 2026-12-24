import mongoose from 'mongoose';
import { getPageAuthorizationService } from 'src/service/page-authorization';
import { crowi, Fixture } from 'src/test/setup';
import { channelForUser } from 'src/notifications/channel';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';

/**
 * Expected instance-scoped channel for `recipient` (feature-redis-key-prefix
 * §1/§2) — computed through the SAME `resolveRedisKeyspace(crowi)` the
 * production `publishNotificationsChange` uses, rather than a hardcoded
 * slug, so this test doesn't have to know/guess what the shared test
 * harness's `CLIENT_URL` resolves to.
 */
const channelFor = (userId: string): string => channelForUser(userId, resolveRedisKeyspace(crowi));

describe('Notification', function () {
  let Notification;

  const ObjectId = mongoose.Types.ObjectId;

  beforeAll(() => {
    Notification = crowi.model('Notification');
  });

  describe('.upsertByActivity', function () {
    describe('valid parameters', function () {
      it('should create', async function () {
        const userId1 = new ObjectId();
        const userId2 = new ObjectId();
        const targetId = new ObjectId();
        const activity = { _id: new ObjectId(), user: userId1, targetModel: 'Page', target: targetId, action: 'COMMENT' };
        return Notification.upsertByActivity(userId2, activity).then(function (notification) {
          expect(notification.user.toString()).toBe(userId2.toString());
          expect(notification.targetModel).toBe('Page');
          expect(notification.target.toString()).toBe(targetId.toString());
          expect(notification.action).toBe('COMMENT');
          expect(notification.status).toBe(Notification.STATUS_UNREAD);
          expect(notification.activities).toHaveLength(1);
        });
      });
    });

    // The caller (activity fan-out / mention dispatcher) selects readable recipients before this runs; judging
    // again here would double the reads on every save of a widely watched page.
    describe('does not re-authorize inside upsertByActivity', () => {
      it('R-8の配送先選定がfilterRecipientsを使いread adapterを使わない既存回帰を維持', async () => {
        const PATH = '/notification-model-test/upsert-no-reauthorization';
        const creatorId = new ObjectId();
        const recipientId = new ObjectId();
        await crowi.model('Page').deleteMany({ path: PATH });
        const [page] = await Fixture.generate('Page', [
          { _id: new ObjectId(), path: PATH, grant: 4 /* OWNER */, creator: creatorId, grantedUsers: [creatorId] },
        ]);

        const service = getPageAuthorizationService(crowi);
        const spies = [
          jest.spyOn(service, 'filterRecipients'),
          jest.spyOn(service, 'resolveAccessContext'),
          jest.spyOn(service, 'decide'),
          jest.spyOn(service, 'decideMany'),
        ];
        const pageFind = jest.spyOn(crowi.model('Page'), 'findById');
        try {
          const activity = { _id: new ObjectId(), user: creatorId, targetModel: 'Page', target: page._id, action: 'COMMENT' };
          const notification = await Notification.upsertByActivity(recipientId, activity);

          // The recipient cannot read this page, and the row is still written: that decision is the caller's.
          expect(notification.user.toString()).toBe(recipientId.toString());
          for (const spy of spies) expect(spy).not.toHaveBeenCalled();
          expect(pageFind).not.toHaveBeenCalled();
        } finally {
          jest.restoreAllMocks();
          await crowi.model('Page').deleteMany({ path: PATH });
        }
      });
    });

    describe('invalid parameters', function () {
      it('should create', function () {
        const user = new ObjectId();
        const activity = {
          user: new ObjectId(),
          targetModel: 'Page2', // invalid
          target: new ObjectId(),
          action: 'COMMENT',
        };

        return expect(Notification.upsertByActivity(user, activity)).rejects.toThrow('Validation failed');
      });
    });

    describe('A week later', () => {
      const user = new ObjectId();
      const target = new ObjectId();

      beforeEach(async () => {
        await Notification.deleteMany({});
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' };
        await Notification.upsertByActivity(user, activity, new Date(2018, 10, 10).getTime());
      });

      it('is 1', async () => {
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' };
        await Notification.upsertByActivity(user, activity, new Date(2018, 10, 16).getTime());
        const count = await Notification.countDocuments({});
        expect(count).toBe(1);
      });

      it('is 2', async () => {
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' };
        await Notification.upsertByActivity(user, activity, new Date(2018, 10, 17).getTime());
        const count = await Notification.countDocuments({});
        expect(count).toBe(2);
      });

      // Only discriminates in a zone with DST (e.g. TZ=America/New_York, which left DST on 2018-11-04).
      it('counts calendar days across the end of daylight saving time', async () => {
        const dstTarget = new ObjectId();
        const activity = () => ({ _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: dstTarget, action: 'COMMENT' });
        await Notification.upsertByActivity(user, activity(), new Date(2018, 10, 1, 12, 30).getTime());
        await Notification.upsertByActivity(user, activity(), new Date(2018, 10, 8, 12, 0).getTime());
        expect(await Notification.countDocuments({ target: dstTarget })).toBe(1);
      });
    });
  });

  describe('.read', () => {
    describe('read', () => {
      const user = new ObjectId();
      let notificationId;

      beforeAll(async () => {
        await Notification.deleteMany({});
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
        const notification = await Notification.upsertByActivity(user, activity);
        notificationId = notification._id;
      });

      it('status is changed correctly', async () => {
        const result = await Notification.read(user);
        expect(result).toEqual({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null });
      });
    });
  });

  describe('.open', () => {
    describe('open', () => {
      const user = new ObjectId();
      let notificationId;

      beforeAll(async () => {
        await Notification.deleteMany({});
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
        const notification = await Notification.upsertByActivity(user, activity);
        notificationId = notification._id;
      });

      it('status is changed correctly', async () => {
        const notification = await Notification.open({ _id: user }, notificationId);
        expect(notification.status).toBe(Notification.STATUS_OPENED);
      });
    });
  });

  describe('realtime invalidation publish (Notification model -> Redis)', () => {
    /**
     * The Notification model registers a `notificationEvent.on('update', ...)`
     * listener that publishes a `{type:'changed'}` tick on the user's
     * per-user Redis channel. Hits all the mutation paths the spec lists
     * (`upsertByActivity`, `open`, `read`) and asserts the publish reaches
     * a mocked Redis client; degrade mode (`crowi.redis === null`) skips
     * the publish without throwing.
     */
    type PublishCall = [channel: string, message: string];

    const restoreRedis = (originalRedis: unknown) => {
      // `crowi.redis` is `any` on the Crowi class; cast through unknown
      // so the test can swap in a stub without leaking the `any`.
      (crowi as unknown as { redis: unknown }).redis = originalRedis;
    };

    let originalRedis: unknown;
    let publishSpy: jest.Mock<Promise<number>, PublishCall>;

    beforeEach(() => {
      originalRedis = (crowi as unknown as { redis: unknown }).redis;
      publishSpy = jest.fn().mockResolvedValue(1);
      (crowi as unknown as { redis: { publish: jest.Mock } }).redis = { publish: publishSpy };
    });

    afterEach(() => {
      restoreRedis(originalRedis);
    });

    /**
     * The model's notificationEvent listener publishes inside a
     * `Promise.resolve().then(...)` so the publish enqueues as a
     * microtask. Flush microtasks twice before asserting — once for the
     * model's `then` queue entry, once for any chained handlers (warn
     * path etc.).
     */
    const flushMicrotasks = async () => {
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    };

    it('publishes on the user channel after upsertByActivity', async () => {
      const recipient = new ObjectId();
      const target = new ObjectId();
      const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' };
      await Notification.upsertByActivity(recipient, activity);
      await flushMicrotasks();

      const matching = publishSpy.mock.calls.filter(([channel]) => channel === channelFor(recipient.toString()));
      expect(matching.length).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(matching[0][1])).toEqual({ type: 'changed' });
    });

    it('publishes on the user channel after mark-as-read (Notification.read)', async () => {
      const recipient = new ObjectId();
      const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
      await Notification.upsertByActivity(recipient, activity);
      publishSpy.mockClear();

      // Simulate the HTTP handler call site, which passes a user-like
      // object with `_id` (not a bare ObjectId).
      await Notification.read({ _id: recipient });
      await flushMicrotasks();

      const matching = publishSpy.mock.calls.filter(([channel]) => channel === channelFor(recipient.toString()));
      expect(matching.length).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(matching[0][1])).toEqual({ type: 'changed' });
    });

    it('publishes on the user channel after Notification.open', async () => {
      const recipient = new ObjectId();
      const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
      const created = await Notification.upsertByActivity(recipient, activity);
      publishSpy.mockClear();

      await Notification.open({ _id: recipient }, created._id);
      await flushMicrotasks();

      const matching = publishSpy.mock.calls.filter(([channel]) => channel === channelFor(recipient.toString()));
      expect(matching.length).toBeGreaterThanOrEqual(1);
    });

    it('publishes nothing when crowi.redis is null (degrade mode)', async () => {
      // Swap in null AFTER the beforeEach mock so the mutation runs
      // against the degrade path.
      (crowi as unknown as { redis: unknown }).redis = null;

      const recipient = new ObjectId();
      const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
      await Notification.upsertByActivity(recipient, activity);
      await flushMicrotasks();

      expect(publishSpy).not.toHaveBeenCalled();
    });

    it('publishes per affected recipient (deduped) after removeActivity', async () => {
      // un-comment / un-like delete the originating activity, which
      // calls `Notification.removeActivity`. Previously this only
      // pulled the activity from the `activities` array (and dropped
      // the row when empty), but never emitted — leaving the bell
      // stale for every recipient. The fix collects affected
      // recipient userIds and emits `update` per unique user.
      const recipientA = new ObjectId();
      const recipientB = new ObjectId();
      const target = new ObjectId();
      const sharedActivity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' };

      // Seed one notification per recipient that points at the same
      // activity — simulates the "watcher A and watcher B both got
      // notified about user X's comment" case.
      await Notification.upsertByActivity(recipientA, sharedActivity);
      await Notification.upsertByActivity(recipientB, sharedActivity);
      publishSpy.mockClear();

      await Notification.removeActivity(sharedActivity);
      await flushMicrotasks();

      // The publish targets must include both recipients exactly once
      // (Set dedupe in the implementation).
      const channels = publishSpy.mock.calls.map(([channel]) => channel);
      expect(channels).toEqual(expect.arrayContaining([channelFor(recipientA.toString()), channelFor(recipientB.toString())]));
      const channelsForA = channels.filter((c) => c === channelFor(recipientA.toString()));
      const channelsForB = channels.filter((c) => c === channelFor(recipientB.toString()));
      expect(channelsForA).toHaveLength(1);
      expect(channelsForB).toHaveLength(1);
    });
  });

  describe('.getUnreadCountByUser', () => {
    const user = new ObjectId();

    describe('initially', () => {
      beforeAll(async () => {
        await Notification.deleteMany({});
      });

      it('is zero', async () => {
        const count = await Notification.getUnreadCountByUser(user);
        expect(count).toBe(0);
      });
    });

    describe('after created', () => {
      beforeAll(async () => {
        const activity = { _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target: new ObjectId(), action: 'COMMENT' };
        await Notification.upsertByActivity(user, activity);
      });

      it('is count correctly', async () => {
        const count = await Notification.getUnreadCountByUser(user);
        expect(count).toBe(1);
      });
    });
  });

  describe('.upsertByActivity seven-day grouping window', () => {
    const groupedRows = async (first: Date, second: Date): Promise<number> => {
      const userId = new ObjectId();
      const target = new ObjectId();
      const activity = () => ({ _id: new ObjectId(), user: new ObjectId(), targetModel: 'Page', target, action: 'COMMENT' });
      await Notification.upsertByActivity(userId, activity(), first.getTime());
      await Notification.upsertByActivity(userId, activity(), second.getTime());
      return Notification.countDocuments({ target });
    };

    // Each pair is exactly seven local calendar days apart; the DST cases only discriminate under a zone such as TZ=America/New_York.
    it.each([
      ['just before midnight', new Date(2018, 4, 10, 23, 59, 59, 999), new Date(2018, 4, 17, 23, 59, 59, 999)],
      ['at midnight', new Date(2018, 4, 10, 0, 0), new Date(2018, 4, 17, 0, 0)],
      ['across a month end', new Date(2018, 3, 28, 12, 0), new Date(2018, 4, 5, 12, 0)],
      ['across the end of February', new Date(2018, 1, 25, 12, 0), new Date(2018, 2, 4, 12, 0)],
      ['across a year end', new Date(2018, 11, 28, 12, 0), new Date(2019, 0, 4, 12, 0)],
      ['across the start of daylight saving time', new Date(2018, 2, 8, 12, 0), new Date(2018, 2, 15, 12, 0)],
      ['across the end of daylight saving time', new Date(2018, 10, 1, 12, 0), new Date(2018, 10, 8, 12, 0)],
      ['back into the skipped hour', new Date(2018, 2, 11, 2, 30), new Date(2018, 2, 18, 2, 30)],
    ])('excludes the row created seven days before and includes one a millisecond later, %s', async (_name, boundary, now) => {
      expect(await groupedRows(boundary, now)).toBe(2);
      expect(await groupedRows(new Date(boundary.getTime() + 1), now)).toBe(1);
    });
  });
});

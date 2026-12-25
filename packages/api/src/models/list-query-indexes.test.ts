import { Types } from 'mongoose';
import { createPageListReadAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';
import { ensurePageIndexes } from 'src/models/page';
import { buildFeedPageFilter, FEED_PAGE_SORT } from 'src/repository/mongoose/feed-query-filter';
import { crowi } from 'src/test/setup';

/**
 * The newest-first listings a reader opens on every visit (notifications, bookmarks, the page list) and the unread
 * notification badge must be served by an index: without one, MongoDB reads every row of the user (or of the whole
 * page collection) and sorts them in memory before applying the limit.
 */

const planNodes = (plan: unknown): Array<Record<string, unknown>> => {
  const found: Array<Record<string, unknown>> = [];
  const walk = (node: unknown) => {
    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (typeof record.stage === 'string') found.push(record);
      for (const value of Object.values(record)) walk(value);
    }
  };
  walk(plan);
  return found;
};

const winningPlan = (explained: unknown): unknown => {
  const planner = (explained as { queryPlanner: { winningPlan: Record<string, unknown> } }).queryPlanner;
  const winning = planner.winningPlan;
  // Since MongoDB 7 the slot-based engine nests the classic plan tree under `queryPlan`.
  return (winning.queryPlan as unknown) ?? winning;
};

const stagesOf = (explained: unknown): string[] => planNodes(winningPlan(explained)).map((node) => node.stage as string);

const indexKeysOf = (explained: unknown): Array<Record<string, number>> =>
  planNodes(winningPlan(explained))
    .filter((node) => node.keyPattern)
    .map((node) => node.keyPattern as Record<string, number>);

describe('newest-first listings and the unread badge use an index', () => {
  const user = new Types.ObjectId();

  describe('Notification', () => {
    beforeAll(async () => {
      const Notification = crowi.model('Notification');
      await Notification.init();
      await Notification.collection.insertMany(
        Array.from({ length: 40 }, (_, i) => ({
          user: i % 2 === 0 ? user : new Types.ObjectId(),
          targetModel: 'Page',
          target: new Types.ObjectId(),
          action: 'COMMENT',
          activities: [new Types.ObjectId()],
          status: i % 3 === 0 ? 'UNREAD' : 'OPENED',
          createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000),
        })),
      );
    });

    it('lists a user’s notifications newest first without an in-memory sort', async () => {
      const explained = await crowi.model('Notification').find({ user }).sort({ createdAt: -1 }).limit(10).explain('queryPlanner');
      expect(stagesOf(explained)).not.toContain('SORT');
    });

    it('counts a user’s unread notifications on an index that holds both the user and the status', async () => {
      const explained = await crowi.model('Notification').find({ user, status: 'UNREAD' }).explain('queryPlanner');
      expect(indexKeysOf(explained)).toContainEqual(expect.objectContaining({ user: 1, status: 1 }));
    });
  });

  describe('Bookmark', () => {
    beforeAll(async () => {
      const Bookmark = crowi.model('Bookmark');
      await Bookmark.init();
      await Bookmark.collection.insertMany(
        Array.from({ length: 40 }, (_, i) => ({
          user: i % 2 === 0 ? user : new Types.ObjectId(),
          page: new Types.ObjectId(),
          createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000),
        })),
      );
    });

    it('lists a user’s bookmarks newest first without an in-memory sort', async () => {
      const explained = await crowi.model('Bookmark').find({ user }).sort({ createdAt: -1 }).limit(10).explain('queryPlanner');
      expect(stagesOf(explained)).not.toContain('SORT');
    });

    it('stamps each bookmark with the time it was made, not the time the server started', async () => {
      const Bookmark = crowi.model('Bookmark');
      const before = Date.now();
      const bookmark = new Bookmark({ user, page: new Types.ObjectId() });
      expect(bookmark.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    });
  });

  describe('Page', () => {
    beforeAll(async () => {
      await ensurePageIndexes(crowi);
      await crowi.model('Page').collection.insertMany(
        Array.from({ length: 150 }, (_, i) => ({
          path: `/list-query-indexes/page-${i}`,
          status: 'published',
          grant: 1,
          updatedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000),
        })),
      );
    });

    it('lists the pages under the root newest first without an in-memory sort', async () => {
      const match = { $and: [{ $or: [{ path: /^\// }] }, { status: 'published' }] };
      const explained = await crowi.model('Page').find(match).sort({ updatedAt: -1 }).limit(50).explain('queryPlanner');
      expect(stagesOf(explained)).not.toContain('SORT');
    });
  });

  describe('reads made when a page is saved or deleted', () => {
    const target = new Types.ObjectId();

    beforeAll(async () => {
      const Watcher = crowi.model('Watcher');
      const Notification = crowi.model('Notification');
      await Watcher.init();
      await Notification.init();
      await Watcher.collection.insertMany(
        Array.from({ length: 40 }, (_, i) => ({
          user: new Types.ObjectId(),
          targetModel: 'Page',
          target: i % 4 === 0 ? target : new Types.ObjectId(),
          status: i % 2 === 0 ? 'WATCH' : 'IGNORE',
        })),
      );
    });

    it.each([
      ['the watchers of a page', () => crowi.model('Watcher').find({ target, status: 'WATCH' })],
      ['the ignorers of a page', () => crowi.model('Watcher').find({ target, status: 'IGNORE' })],
      ['the watcher rows of a deleted page', () => crowi.model('Watcher').find({ targetModel: 'Page', target })],
      ['the notifications of a removed activity', () => crowi.model('Notification').find({ target, action: { $in: ['COMMENT'] } })],
    ])('reads %s from an index', async (_name, query) => {
      const explained = await query().explain('queryPlanner');
      expect(stagesOf(explained)).not.toContain('COLLSCAN');
    });
  });

  describe('PageRead', () => {
    beforeAll(async () => {
      await ensurePageIndexes(crowi);
      const PageRead = crowi.model('PageRead');
      await PageRead.init();
      await PageRead.collection.insertMany(Array.from({ length: 40 }, () => ({ user, page: new Types.ObjectId(), lastReadRevisionId: null, readAt: null })));
    });

    it('scans a feed for unread pages without an in-memory sort', async () => {
      const scope = await createPageListReadAuthorizer(crowi)({ actorId: user.toString(), lifecycle: 'live' });
      const explained = await crowi
        .model('Page')
        .find(buildFeedPageFilter({ scope, plan: { match: [], exclude: [] } }))
        .sort(FEED_PAGE_SORT)
        .limit(101)
        .explain('queryPlanner');
      expect(stagesOf(explained)).not.toContain('SORT');
      expect(indexKeysOf(explained)).toContainEqual({ updatedAt: -1, _id: -1 });
    });

    it('looks read rows up by reader and page', async () => {
      const explained = await crowi
        .model('PageRead')
        .find({ user, page: { $in: [new Types.ObjectId(), new Types.ObjectId()] } })
        .explain('queryPlanner');
      expect(indexKeysOf(explained)).toContainEqual({ user: 1, page: 1 });
    });
  });
});

import { faker } from '@faker-js/faker';
import mongoose from 'mongoose';
import { getPageAuthorizationService } from 'src/service/page-authorization';
import { crowi, Fixture } from 'src/test/setup';

describe('Activity', function () {
  let Activity;
  let User;
  let Page;
  let Comment;
  let Watcher;
  let conn;
  const ObjectId = mongoose.Types.ObjectId;

  beforeAll(() => {
    Activity = crowi.model('Activity');
    User = crowi.model('User');
    Page = crowi.model('Page');
    Comment = crowi.model('Comment');
    Watcher = crowi.model('Watcher');
  });

  describe('.createByParameters', function () {
    describe('correct parameters', function () {
      it('should create', function () {
        const userId = new ObjectId();
        const targetId = new ObjectId();

        const parameters = {
          user: userId,
          targetModel: 'Page',
          target: targetId,
          action: 'COMMENT',
        };

        return Activity.createByParameters(parameters).then(function (activity) {
          expect(activity.user).toBe(userId);
          expect(activity.target).toBe(targetId);
          expect(activity.targetModel).toBe('Page');
          expect(activity.action).toBe('COMMENT');
        });
      });
    });

    describe('invalid parameters', function () {
      it('should not create', function () {
        const userId = new ObjectId();
        const targetId = new ObjectId();

        const parameters = {
          user: userId,
          targetModel: 'Page2', // validation error
          target: targetId,
          action: 'COMMENT',
        };

        return expect(Activity.createByParameters(parameters)).rejects.toThrow('Activity validation failed');
      });
    });
  });

  describe('same-millisecond activities', () => {
    const user = new ObjectId();
    const target = new ObjectId();

    afterAll(async () => {
      await Activity.deleteMany({ user });
    });

    it('keeps both activities that share user, target, action and createdAt', async () => {
      const parameters = { user, targetModel: 'Page', target, action: 'MENTION', createdAt: new Date('2026-01-01T00:00:00.000Z') };

      await Activity.createByParameters({ ...parameters });
      await Activity.createByParameters({ ...parameters });

      expect(await Activity.countDocuments({ user, target })).toBe(2);
    });
  });

  describe('.findByUser', () => {
    const user = new ObjectId();
    const otherUser = new ObjectId();

    afterAll(async () => {
      await Activity.deleteMany({ user: { $in: [user, otherUser] } });
    });

    it("returns only the user's activities, newest first", async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day));
      const create = (owner: mongoose.Types.ObjectId, day: number) =>
        Activity.createByParameters({ user: owner, targetModel: 'Page', target: new ObjectId(), action: 'MENTION', createdAt: at(day) });

      await create(user, 2);
      await create(otherUser, 3);
      await create(user, 1);
      await create(user, 4);

      const activities = await Activity.findByUser(user);

      expect(activities.map((a) => a.createdAt)).toEqual([at(4), at(2), at(1)]);
      expect(activities.every((a) => String(a.user) === String(user))).toBe(true);
    });
  });

  describe('.removeByParameters', () => {
    describe('correct parameters', () => {
      const user = new ObjectId();
      const target = new ObjectId();
      const parameters = { user, targetModel: 'Page', target, action: 'COMMENT' };

      beforeAll(async () => {
        await Activity.createByParameters(parameters);
      });

      it('should remove', async () => {
        const { deletedCount } = await Activity.removeByParameters(parameters);
        expect(deletedCount).toBe(1);
      });
    });

    describe('every matching row', () => {
      const user = new ObjectId();
      const target = new ObjectId();
      const comment = new ObjectId();
      const parameters = { user, targetModel: 'Page', target, eventModel: 'Comment', event: comment, action: 'COMMENT' };

      afterEach(async () => {
        await Activity.deleteMany({ user });
      });

      it('announces each row it deletes and deletes exactly those rows, not one added after the search', async () => {
        const first = await Activity.createByParameters(parameters);
        const second = await Activity.createByParameters(parameters);
        const other = await Activity.createByParameters({ ...parameters, action: 'LIKE' });
        const announced: string[] = [];
        const lateId = new ObjectId();
        let late: Promise<unknown> | undefined;
        // A listener runs after the search and before the delete: the row it adds was not announced, so it must stay.
        const onRemove = (activity: { _id: { toHexString: () => string } }) => {
          announced.push(activity._id.toHexString());
          late ??= Activity.collection.insertOne({ ...parameters, _id: lateId, createdAt: new Date() } as never);
        };
        const activityEvent = crowi.event('Activity');
        activityEvent.on('remove', onRemove);
        try {
          const { deletedCount } = await Activity.removeByParameters(parameters);
          await late;
          expect(deletedCount).toBe(2);
          expect(announced.sort()).toEqual([first._id.toHexString(), second._id.toHexString()].sort());
        } finally {
          activityEvent.off('remove', onRemove);
        }
        expect(await Activity.exists({ _id: lateId })).toBeTruthy();
        await crowi.drainSideEffects();
        expect(await Activity.exists({ _id: { $in: [first._id, second._id] } })).toBeNull();
        expect(await Activity.exists({ _id: other._id })).toBeTruthy();
      });
    });
  });

  describe('.removeByPageCommentDelete', () => {
    const user = new ObjectId();
    const page = new ObjectId();
    const comment = new ObjectId();
    const source = { _id: comment, page, creator: user };

    afterEach(async () => {
      await Activity.deleteMany({ user });
    });

    it('removes every COMMENT row of the comment, announcing each, and keeps rows of other comments, actions and creators', async () => {
      const mine = await Promise.all([Activity.createByPageComment(source), Activity.createByPageComment(source)]);
      const otherComment = await Activity.createByPageComment({ ...source, _id: new ObjectId() });
      const otherAction = await Activity.createByParameters({
        user,
        targetModel: 'Page',
        target: page,
        eventModel: 'Comment',
        event: comment,
        action: 'MENTION',
      });
      await crowi.drainSideEffects();
      const announced: string[] = [];
      const onRemove = (activity: { _id: { toHexString: () => string } }) => announced.push(activity._id.toHexString());
      const activityEvent = crowi.event('Activity');
      activityEvent.on('remove', onRemove);
      let result: { deletedCount: number };
      try {
        result = await Activity.removeByPageCommentDelete(source);
      } finally {
        activityEvent.off('remove', onRemove);
      }
      await crowi.drainSideEffects();
      expect(result.deletedCount).toBe(2);
      expect(announced.sort()).toEqual(mine.map((row) => row._id.toHexString()).sort());
      expect(await Activity.countDocuments({ _id: { $in: [otherComment._id, otherAction._id] } })).toBe(2);
    });

    it('removes nothing when no row matches', async () => {
      const { deletedCount } = await Activity.removeByPageCommentDelete(source);
      expect(deletedCount).toBe(0);
    });
  });

  describe('Target users', () => {
    const userIds = [new ObjectId(), new ObjectId(), new ObjectId()];
    const pageId = new ObjectId();

    beforeAll(async () => {
      // Scope cleanup to this block's owned users/page (do NOT wipe the
      // shared User table — that deletes other blocks' seed users and causes
      // 401 flake on JWT re-auth elsewhere). All Comment/Watcher/Activity rows
      // this block produces are keyed on these users or this page.
      await Promise.all([
        User.deleteMany({ _id: { $in: userIds } }),
        Page.deleteMany({ _id: pageId }),
        Comment.deleteMany({ page: pageId }),
        Watcher.deleteMany({ user: { $in: userIds } }),
        Activity.deleteMany({ user: { $in: userIds } }),
      ]);

      const users = [
        { _id: userIds[0], email: faker.internet.email(), status: User.STATUS_ACTIVE },
        { _id: userIds[1], email: faker.internet.email(), status: User.STATUS_ACTIVE },
        { _id: userIds[2], email: faker.internet.email(), status: User.STATUS_SUSPENDED },
      ];
      const pages = [{ _id: pageId, path: `/${faker.lorem.word()}`, grant: Page.GRANT_PUBLIC, creator: userIds[0] }];
      const comments = userIds.map((userId) => ({ page: pageId, creator: userId, comment: faker.lorem.word() }));

      // Comment's post-save hook re-fetches its Page (comment.ts) to check
      // it wasn't concurrently trashed/moved; racing this against the Page
      // fixture's own save (unordered Promise.all) can find the Page still
      // unsaved and misfire that check. User and Page are independent and
      // stay parallel; Comment must wait for Page to exist.
      await Promise.all([Fixture.generate('User', users), Fixture.generate('Page', pages)]);
      await Fixture.generate('Comment', comments);
    });

    afterEach(async () => {
      await Promise.all([Watcher, Activity].map((model) => model.deleteMany({})));
    });

    describe('Action User and Suspended User', () => {
      let notificationUsers;
      beforeEach(async () => {
        await Activity.deleteMany({});
        const activity = await Activity.createByParameters({ user: userIds[0], target: pageId, targetModel: 'Page', action: 'COMMENT' });
        notificationUsers = (await activity.getNotificationTargetUsers()).map(String);
      });

      it('is not contain action user', () => {
        expect(notificationUsers).not.toContain(String(userIds[0]));
      });

      it('is not contain suspended user', () => {
        expect(notificationUsers).not.toContain(String(userIds[2]));
      });
    });

    describe('Watch', () => {
      beforeEach(async () => {
        await Watcher.deleteMany({});
        await Watcher.watchByPageId(userIds[1], pageId, Watcher.STATUS_WATCH);
      });

      it('is watched', async () => {
        const activity = await Activity.createByParameters({ user: userIds[0], target: pageId, targetModel: 'Page', action: 'COMMENT' });
        const notificationUsers = (await activity.getNotificationTargetUsers()).map(String);

        expect(notificationUsers).toContain(String(userIds[1]));
      });
    });

    describe('Ignore', () => {
      beforeEach(async () => {
        await Watcher.deleteMany({});
        await Watcher.watchByPageId(userIds[1], pageId, Watcher.STATUS_IGNORE);
      });

      it('is ignored', async () => {
        const activity = await Activity.createByParameters({ user: userIds[0], target: pageId, targetModel: 'Page', action: 'COMMENT' });
        const notificationUsers = (await activity.getNotificationTargetUsers()).map(String);

        expect(notificationUsers).not.toContain(String(userIds[1]));
      });
    });

    // feature-watch-autosubscribe — fan-out is now watcher-only. The
    // implicit set (page creator + past comment authors + revision
    // authors) is gone: only explicit WATCH watchers are notified.
    describe('Watcher-only fan-out (no implicit set)', () => {
      beforeEach(async () => {
        await Watcher.deleteMany({});
      });

      it('notifies nobody when there are no WATCH watchers, even though all users commented', async () => {
        // userIds[0..2] all have Comment rows on the page (see fixtures),
        // and userIds[0] is the page creator — under the legacy implicit
        // set they would be notified. Watcher-only fan-out returns empty.
        const activity = await Activity.createByParameters({ user: userIds[0], target: pageId, targetModel: 'Page', action: 'COMMENT' });
        const notificationUsers = (await activity.getNotificationTargetUsers()).map(String);

        expect(notificationUsers).toHaveLength(0);
      });

      it('notifies only explicit WATCH watchers (not implicit comment authors)', async () => {
        // Only userIds[1] explicitly watches; userIds[0] (creator + action
        // user) and userIds[2] (comment author) do not.
        await Watcher.watchByPageId(userIds[1], pageId, Watcher.STATUS_WATCH);

        const activity = await Activity.createByParameters({ user: userIds[0], target: pageId, targetModel: 'Page', action: 'COMMENT' });
        const notificationUsers = (await activity.getNotificationTargetUsers()).map(String);

        expect(notificationUsers).toEqual([String(userIds[1])]);
      });
    });
  });

  describe('Recipient authorization', () => {
    const creatorId = new ObjectId();
    const watcherId = new ObjectId();
    const actorId = new ObjectId();
    const PATH_PREFIX = '/activity-recipient-authorization-test/';

    const seedPage = async (overrides: Record<string, unknown> = {}) => {
      const _id = new ObjectId();
      await Fixture.generate('Page', [{ _id, path: `${PATH_PREFIX}${_id}`, grant: Page.GRANT_PUBLIC, creator: creatorId, ...overrides }]);
      return _id as mongoose.Types.ObjectId;
    };
    const recipientsOf = async (pageId: mongoose.Types.ObjectId) => {
      const activity = await Activity.createByParameters({ user: actorId, target: pageId, targetModel: 'Page', action: 'COMMENT' });
      return (await activity.getNotificationTargetUsers()).map(String);
    };

    beforeAll(async () => {
      await User.deleteMany({ _id: { $in: [creatorId, watcherId, actorId] } });
      await Fixture.generate('User', [
        { _id: creatorId, email: faker.internet.email(), status: User.STATUS_ACTIVE },
        { _id: watcherId, email: faker.internet.email(), status: User.STATUS_ACTIVE },
        { _id: actorId, email: faker.internet.email(), status: User.STATUS_ACTIVE },
      ]);
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await Promise.all([
        Watcher.deleteMany({ user: watcherId }),
        Activity.deleteMany({ user: actorId }),
        Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      ]);
    });

    afterAll(async () => {
      await User.deleteMany({ _id: { $in: [creatorId, watcherId, actorId] } });
    });

    it('drops a watcher who can no longer read the page', async () => {
      const pageId = await seedPage();
      await Watcher.watchByPageId(watcherId, pageId, Watcher.STATUS_WATCH);
      expect(await recipientsOf(pageId)).toEqual([String(watcherId)]);

      // The grant tightens after the watcher started watching; only the creator can read it now.
      await Page.collection.updateOne({ _id: pageId }, { $set: { grant: Page.GRANT_OWNER, grantedUsers: [creatorId] } });

      expect(await recipientsOf(pageId)).toEqual([]);
    });

    it('keeps a watcher who can still read the page', async () => {
      const readable = await seedPage({ grant: Page.GRANT_SPECIFIED, grantedUsers: [creatorId, watcherId] });
      await Watcher.watchByPageId(watcherId, readable, Watcher.STATUS_WATCH);
      const stillPublic = await seedPage();
      await Watcher.watchByPageId(watcherId, stillPublic, Watcher.STATUS_WATCH);

      expect(await recipientsOf(readable)).toEqual([String(watcherId)]);
      expect(await recipientsOf(stillPublic)).toEqual([String(watcherId)]);
    });

    it('returns no recipients when the page is gone or the decision throws', async () => {
      const gone = await seedPage();
      await Watcher.watchByPageId(watcherId, gone, Watcher.STATUS_WATCH);
      await Page.collection.deleteOne({ _id: gone });
      expect(await recipientsOf(gone)).toEqual([]);

      const readable = await seedPage();
      await Watcher.watchByPageId(watcherId, readable, Watcher.STATUS_WATCH);
      jest.spyOn(getPageAuthorizationService(crowi), 'filterRecipients').mockRejectedValue(new Error('authorization unavailable'));
      expect(await recipientsOf(readable)).toEqual([]);
    });
  });

  // The like handler passes the loaded Page document and the request user; `target` is a Mixed path, so a document
  // there is never cast to its id for the watcher lookup or the unlike query.
  describe('.createByPageLike / .removeByPageUnlike', () => {
    const creatorId = new ObjectId();
    const watcherId = new ObjectId();
    const ignorerId = new ObjectId();
    const likerId = new ObjectId();
    const userIds = [creatorId, watcherId, ignorerId, likerId];
    const PATH_PREFIX = '/activity-like-notification-test/';
    let Notification;
    let pageId: mongoose.Types.ObjectId;
    let page;
    let liker;

    const likeNotifications = () => Notification.find({ target: pageId, action: 'LIKE' }).lean();

    beforeAll(async () => {
      Notification = crowi.model('Notification');
      await User.deleteMany({ _id: { $in: userIds } });
      await Fixture.generate(
        'User',
        userIds.map((_id) => ({ _id, email: faker.internet.email(), status: User.STATUS_ACTIVE })),
      );
    });

    beforeEach(async () => {
      pageId = new ObjectId();
      await Fixture.generate('Page', [{ _id: pageId, path: `${PATH_PREFIX}${pageId}`, grant: Page.GRANT_PUBLIC, creator: creatorId }]);
      await Watcher.watchByPageId(watcherId, pageId, Watcher.STATUS_WATCH);
      await Watcher.watchByPageId(ignorerId, pageId, Watcher.STATUS_IGNORE);
      await Watcher.watchByPageId(likerId, pageId, Watcher.STATUS_WATCH);
      page = await Page.findById(pageId);
      liker = await User.findById(likerId);
    });

    afterEach(async () => {
      await crowi.drainSideEffects();
      await Promise.all([
        Watcher.deleteMany({ target: pageId }),
        Activity.deleteMany({ target: pageId }),
        Notification.deleteMany({ target: pageId }),
        Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      ]);
    });

    afterAll(async () => {
      await User.deleteMany({ _id: { $in: userIds } });
    });

    it('records the like against the page id and notifies the watchers, not the liker or an ignorer', async () => {
      const activity = await Activity.createByPageLike(page, liker);
      await crowi.drainSideEffects();

      expect(String(activity.target)).toBe(String(pageId));
      expect((await likeNotifications()).map((n) => String(n.user))).toEqual([String(watcherId)]);
    });

    it('removes the like activity and its notification reference on unlike', async () => {
      await Activity.createByPageLike(page, liker);
      await crowi.drainSideEffects();
      await Activity.removeByPageUnlike(page, liker);
      await crowi.drainSideEffects();

      expect(await Activity.countDocuments({ target: pageId, action: 'LIKE' })).toBe(0);
      expect(await likeNotifications()).toEqual([]);
    });

    it('drops every matching like activity from the notifications on unlike, not only the first', async () => {
      // Two LIKE rows for the same user and page (both referenced by the watcher's notification) must both leave it.
      // Likes recorded before the target held the page id stored a copy of the page instead; those rows matched no
      // watcher, created no notification and match no query, so they are left alone.
      const stale = await Activity.createByParameters({ user: likerId, targetModel: 'Page', target: pageId, action: 'LIKE' });
      await crowi.drainSideEffects();
      await Activity.createByPageLike(page, liker);
      await crowi.drainSideEffects();

      await Activity.removeByPageUnlike(page, liker);
      await crowi.drainSideEffects();

      expect(await Activity.countDocuments({ target: pageId, action: 'LIKE' })).toBe(0);
      const remaining = await likeNotifications();
      expect(remaining.flatMap((n) => n.activities.map(String))).not.toContain(String(stale._id));
      expect(remaining).toEqual([]);
    });
  });

  describe('.createLikeForService / .startWatcherFanOut', () => {
    const creatorId = new ObjectId();
    const watcherId = new ObjectId();
    const likerId = new ObjectId();
    const PATH_PREFIX = '/activity-like-for-service-test/';
    let Notification;
    let pageId: mongoose.Types.ObjectId;

    const likeNotifications = () => Notification.find({ target: pageId, action: 'LIKE' }).lean();

    beforeAll(async () => {
      Notification = crowi.model('Notification');
      await User.deleteMany({ _id: { $in: [creatorId, watcherId, likerId] } });
      await Fixture.generate(
        'User',
        [creatorId, watcherId, likerId].map((_id) => ({ _id, email: faker.internet.email(), status: User.STATUS_ACTIVE })),
      );
    });

    beforeEach(async () => {
      pageId = new ObjectId();
      await Fixture.generate('Page', [{ _id: pageId, path: `${PATH_PREFIX}${pageId}`, grant: Page.GRANT_PUBLIC, creator: creatorId }]);
      await Watcher.watchByPageId(watcherId, pageId, Watcher.STATUS_WATCH);
    });

    afterEach(async () => {
      await crowi.drainSideEffects();
      await Promise.all([
        Watcher.deleteMany({ target: pageId }),
        Activity.deleteMany({ target: pageId }),
        Notification.deleteMany({ target: pageId }),
        Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      ]);
    });

    it('saves a LIKE whose target is already the page id and starts no notifications by itself', async () => {
      const activity = await Activity.createLikeForService(pageId, likerId);
      await crowi.drainSideEffects();

      expect(activity.target).toBeInstanceOf(ObjectId);
      expect(activity.$locals.skipServiceWatcherFanOut).toBeUndefined();
      expect(await Activity.countDocuments({ target: pageId, action: 'LIKE', user: likerId })).toBe(1);
      expect(await likeNotifications()).toEqual([]);
    });

    it('notifies the watchers once startWatcherFanOut is called, and a later save of the Document fans out again by the hook', async () => {
      const activity = await Activity.createLikeForService(pageId, likerId);
      Activity.startWatcherFanOut(activity);
      await crowi.drainSideEffects();
      expect((await likeNotifications()).map((n) => String(n.user))).toEqual([String(watcherId)]);

      // The suppression was for that one save only.
      const spy = jest.spyOn(Activity, 'startWatcherFanOut');
      await activity.save();
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('keeps the hook fan-out for a LIKE saved the ordinary way', async () => {
      await Activity.createByParameters({ user: likerId, targetModel: 'Page', target: pageId, action: 'LIKE' });
      await crowi.drainSideEffects();
      expect((await likeNotifications()).map((n) => String(n.user))).toEqual([String(watcherId)]);
    });
  });

  describe('.createCommentForService', () => {
    const creatorId = new ObjectId();
    const watcherId = new ObjectId();
    const commenterId = new ObjectId();
    const PATH_PREFIX = '/activity-comment-for-service-test/';
    let Notification;
    let pageId: mongoose.Types.ObjectId;
    let commentId: mongoose.Types.ObjectId;

    const commentNotifications = () => Notification.find({ target: pageId, action: 'COMMENT' }).lean();
    const source = () => ({ _id: commentId, page: pageId, creator: commenterId });

    beforeAll(async () => {
      Notification = crowi.model('Notification');
      await User.deleteMany({ _id: { $in: [creatorId, watcherId, commenterId] } });
      await Fixture.generate(
        'User',
        [creatorId, watcherId, commenterId].map((_id) => ({ _id, email: faker.internet.email(), status: User.STATUS_ACTIVE })),
      );
    });

    beforeEach(async () => {
      pageId = new ObjectId();
      commentId = new ObjectId();
      await Fixture.generate('Page', [{ _id: pageId, path: `${PATH_PREFIX}${pageId}`, grant: Page.GRANT_PUBLIC, creator: creatorId }]);
      await Watcher.watchByPageId(watcherId, pageId, Watcher.STATUS_WATCH);
    });

    afterEach(async () => {
      await crowi.drainSideEffects();
      await Promise.all([
        Watcher.deleteMany({ target: pageId }),
        Activity.deleteMany({ target: pageId }),
        Notification.deleteMany({ target: pageId }),
        Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      ]);
    });

    it('saves the COMMENT row with its page, event and creator and notifies nobody by itself', async () => {
      const upsert = jest.spyOn(Notification, 'upsertByActivity');
      try {
        const activity = await Activity.createCommentForService(source());
        await crowi.drainSideEffects();
        expect(activity).toMatchObject({ action: 'COMMENT', targetModel: 'Page', eventModel: 'Comment' });
        expect(String(activity.event)).toBe(String(commentId));
        expect(String(activity.user)).toBe(String(commenterId));
        expect(activity.$locals.skipServiceWatcherFanOut).toBeUndefined();
        expect(upsert).not.toHaveBeenCalled();
        expect(await commentNotifications()).toEqual([]);
      } finally {
        upsert.mockRestore();
      }
    });

    it('notifies the watchers once, and only once startWatcherFanOut is called; a later save fans out by the hook', async () => {
      const activity = await Activity.createCommentForService(source());
      Activity.startWatcherFanOut(activity);
      await crowi.drainSideEffects();
      expect((await commentNotifications()).map((n) => String(n.user))).toEqual([String(watcherId)]);

      const target = jest.spyOn(activity, 'getNotificationTargetUsers');
      await activity.save();
      await crowi.drainSideEffects();
      expect(target).toHaveBeenCalledTimes(1);
      target.mockRestore();
    });

    it('is marked during its own save, and a failed save stores no row', async () => {
      const save = jest.spyOn(Activity.prototype, 'save').mockImplementationOnce(async function (this: { $locals: Record<string, unknown> }) {
        expect(this.$locals.skipServiceWatcherFanOut).toBe(true);
        throw new Error('save failed');
      });
      try {
        await expect(Activity.createCommentForService(source())).rejects.toThrow('save failed');
      } finally {
        save.mockRestore();
      }
      expect(await Activity.countDocuments({ target: pageId })).toBe(0);
    });

    it('keeps the hook fan-out for a COMMENT saved the ordinary way, with no second start', async () => {
      const fanOut = jest.spyOn(Activity, 'startWatcherFanOut');
      await Activity.createByPageComment(source());
      await crowi.drainSideEffects();
      expect(fanOut).not.toHaveBeenCalled(); // the hook calls the closure, not the static
      expect((await commentNotifications()).map((n) => String(n.user))).toEqual([String(watcherId)]);
      fanOut.mockRestore();
    });

    it('removes exactly the rows of the same parameters', async () => {
      await Activity.createCommentForService(source());
      await Activity.createCommentForService({ ...source(), _id: new ObjectId() });
      await Activity.removeByPageCommentDelete(source());
      expect(await Activity.countDocuments({ target: pageId, action: 'COMMENT' })).toBe(1);
    });
  });

  // RFC-0002 Phase 8: createByPageMention + MENTION skip-fan-out guard.
  describe('.createByPageMention (RFC-0002 Phase 8)', () => {
    const authorId = new ObjectId();
    const mentionedId = new ObjectId();
    const pageId = new ObjectId();

    beforeEach(async () => {
      await Activity.deleteMany({});
    });

    it('creates a MENTION activity for (page, mentionedUser, author)', async () => {
      const activity = await Activity.createByPageMention({ _id: pageId }, { _id: mentionedId }, { _id: authorId });
      expect(activity.action).toBe('MENTION');
      expect(activity.targetModel).toBe('Page');
      expect(String(activity.target)).toBe(String(pageId));
      expect(String(activity.user)).toBe(String(authorId));
    });

    it('accepts MENTION via schema enum (i.e. ActivityDefine.getSupportActionNames includes MENTION)', async () => {
      const activity = await Activity.createByParameters({
        user: authorId,
        target: pageId,
        targetModel: 'Page',
        action: 'MENTION',
      });
      expect(activity.action).toBe('MENTION');
    });

    it('post-save hook skips watchers fan-out for MENTION', async () => {
      // If the post-save hook ran getNotificationTargetUsers + upsertByActivity
      // for MENTION, Notification would have rows after we save. The hook is
      // intentionally a no-op for MENTION (the dispatcher writes directly).
      const Notification = crowi.model('Notification');
      await Notification.deleteMany({});

      await Activity.createByPageMention({ _id: pageId }, { _id: mentionedId }, { _id: authorId });
      // Give the synchronous post-save microtask a chance to (not) run.
      await new Promise((r) => setImmediate(r));

      const created = await Notification.find({ action: 'MENTION' });
      expect(created).toHaveLength(0);
    });
  });
});

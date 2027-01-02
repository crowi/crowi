import { type AccessChangeCommand, ALL_SCOPES } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { readAccessChangePlan } from 'src/models/access-change-plan';

import type { ActivityDocument } from 'src/models/activity';
import type { NotificationDocument } from 'src/models/notification';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { approveAccessChange, rejectAccessChange, reviewAccessChange } from 'src/service/page-access/access-change-approval';
import * as accessChangeExecution from 'src/service/page-access/access-change-execution';
import { type AccessChangePrincipal, AccessChangeRefusal, proposeAccessChange } from 'src/service/page-access/access-change-plans';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import { ensureUserHomeAccess } from 'src/service/page-access/user-home-access';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as authorizationRead from 'src/service/page-authorization-read';
import {
  binding,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/feed-services';
import { type MongoOp, projectionOf, recordMongoOps } from 'src/test/mongo-ops';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * RFC-0006 Phase 4 Batch 3 — integration tests for the migrated
 * `notification` resource. The literal-path `/notifications/status`
 * route MUST resolve before `/notifications/:id/open`; the unread-
 * count and open-by-id paths each have their own block to cover that
 * ordering. Foreign-user notifications surface 404 (not 403) so we do
 * not leak the existence of another user's data.
 */

const cleanupPathPrefix = async (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Notification = crowi.model('Notification');
  const Activity = crowi.model('Activity');
  const filter = { path: { $regex: `^${prefix}` } };
  const pages = await Page.find(filter).select('_id').lean();
  const pageIds = pages.map((p: { _id: Types.ObjectId }) => p._id);
  await Promise.all([
    Page.deleteMany(filter),
    Revision.deleteMany(filter),
    Notification.deleteMany({ target: { $in: pageIds } }),
    Activity.deleteMany({ target: { $in: pageIds } }),
  ]);
};

/**
 * Seed a notification directly via the model so tests can deterministically
 * control state — see the ts-rest era test for the post-save hook rationale.
 */
const seedNotification = async (params: {
  recipient: Types.ObjectId;
  actor: Types.ObjectId;
  pageId: string | Types.ObjectId;
  action?: 'COMMENT' | 'LIKE';
  status?: 'UNREAD' | 'UNOPENED' | 'OPENED';
  createdAt?: Date;
}): Promise<NotificationDocument> => {
  const Notification = crowi.model('Notification');
  const Activity = crowi.model('Activity');

  const action = params.action ?? 'COMMENT';
  const target = typeof params.pageId === 'string' ? new Types.ObjectId(params.pageId) : params.pageId;
  const status = params.status ?? 'UNREAD';

  const activityDoc = new Activity({
    user: params.actor,
    targetModel: 'Page',
    target,
    action,
  }) as ActivityDocument;
  await Activity.collection.insertOne(activityDoc.toObject());

  const notification = (await Notification.create({
    user: params.recipient,
    targetModel: 'Page',
    target,
    action,
    activities: [activityDoc._id],
    status,
    ...(params.createdAt ? { createdAt: params.createdAt } : {}),
  })) as NotificationDocument;

  return notification;
};

const REDACTED_TARGET = { _id: '', path: '', status: null };

let planSeq = 0;
const planKey = () => `notification-plan-${Date.now().toString(36)}-${planSeq++}-xxxxxxxx`;

const webPrincipal = (userId: Types.ObjectId): AccessChangePrincipal => ({
  userId,
  admin: true,
  scopes: ALL_SCOPES,
  credential: { kind: 'web', scopes: [] },
});

/** A proposal a token made, so it gets a notification row. */
const proposeByToken = async (userId: Types.ObjectId, command: AccessChangeCommand) => {
  const result = await proposeAccessChange(crowi, { ...webPrincipal(userId), credential: { kind: 'pat', scopes: [] } }, { command }, planKey());
  if (result instanceof AccessChangeRefusal) throw new Error(`refused: ${result.code}`);
  return result;
};

const planDocOf = async (planId: string) => {
  const doc = await readAccessChangePlan(crowi, new Types.ObjectId(planId));
  if (!doc) throw new Error('no plan');
  return doc;
};

describe('Routes /api/notifications (Hono)', () => {
  const PATH_PREFIX = '/hono-notification-test/';
  let recipient: { _id: Types.ObjectId };
  let actor: { _id: Types.ObjectId };
  let recipientToken: string;
  let actorToken: string;

  beforeAll(async () => {
    const r = await createTestUser({
      name: 'Notif Recipient',
      username: 'honoNotifRecipient',
      email: 'hono-notif-recipient@example.com',
    });
    recipient = r.user;
    recipientToken = r.accessToken;

    const a = await createTestUser({
      name: 'Notif Actor',
      username: 'honoNotifActor',
      email: 'hono-notif-actor@example.com',
    });
    actor = a.user;
    actorToken = a.accessToken;
  });

  // Tighten a page so only its creator (the actor) can read it, as if the grant changed after the notification
  // was created.
  const makeUnreadableToRecipient = (pageId: string) =>
    crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { grant: 4 /* OWNER */, grantedUsers: [actor._id] } });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
    const Notification = crowi.model('Notification');
    const Activity = crowi.model('Activity');
    await Promise.all([
      Notification.deleteMany({ user: { $in: [recipient._id, actor._id] } }),
      Activity.deleteMany({ user: { $in: [recipient._id, actor._id] } }),
    ]);
  });

  describe('GET /api/notifications', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/notifications');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns an empty list with default pager when there are no notifications', async () => {
      const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));

      expect(res.status).toBe(200);
      expect(res.body.notifications).toEqual([]);
      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
    });

    it('returns serialized notifications newest-first with target as PageRef and actionUsers populated', async () => {
      const page = await createPageViaApi(recipientToken, `${PATH_PREFIX}list-1`, '# n1');

      const seeded = await seedNotification({
        recipient: recipient._id,
        actor: actor._id,
        pageId: page._id,
        action: 'COMMENT',
      });

      const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.notifications)).toBe(true);
      expect(res.body.notifications).toHaveLength(1);

      const n = res.body.notifications[0];
      expect(n._id).toBe(seeded._id.toString());
      expect(n.user).toBe(recipient._id.toString());
      expect(n.targetModel).toBe('Page');
      expect(n.target).toEqual({ _id: page._id, path: page.path, status: expect.any(String) });
      expect(n.action).toBe('COMMENT');
      expect(n.status).toBe('UNREAD');
      expect(Array.isArray(n.actionUsers)).toBe(true);
      expect(n.actionUsers).toHaveLength(1);
      expect(n.actionUsers[0]._id).toBe(actor._id.toString());
      expect(n.actionUsers[0].username).toBe('honoNotifActor');
    });

    it('shows a deleted actor as the blank deleted user and a suspended one as usual, once each', async () => {
      const User = crowi.model('User');
      const suspended = await createTestUser({ name: 'Notif Suspended', username: 'honoNotifSuspended', email: 'hono-notif-suspended@example.com' });
      const page = await createPageViaApi(recipientToken, `${PATH_PREFIX}gone-actors`, '# n');
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page._id, action: 'COMMENT' });
      await seedNotification({ recipient: recipient._id, actor: suspended.user._id, pageId: page._id, action: 'LIKE' });
      await User.collection.updateOne({ _id: actor._id }, { $set: { status: User.STATUS_DELETED } });
      await User.collection.updateOne({ _id: suspended.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
      try {
        const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));

        expect(res.status).toBe(200);
        const byAction = (action: string) => res.body.notifications.find((n: { action: string }) => n.action === action);
        expect(byAction('COMMENT').actionUsers).toHaveLength(1);
        expect(byAction('COMMENT').actionUsers[0]).toMatchObject({ _id: String(actor._id), name: '', username: '', email: '', deleted: true });
        expect(byAction('LIKE').actionUsers[0]).toMatchObject({ _id: String(suspended.user._id), username: 'honoNotifSuspended' });
        expect(byAction('LIKE').actionUsers[0]).not.toHaveProperty('deleted');
      } finally {
        await User.collection.updateOne({ _id: actor._id }, { $set: { status: User.STATUS_ACTIVE } });
      }
    });

    it('honors limit / offset and computes pager.next correctly', async () => {
      const pages = await Promise.all([
        createPageViaApi(recipientToken, `${PATH_PREFIX}p-a`, '# a'),
        createPageViaApi(recipientToken, `${PATH_PREFIX}p-b`, '# b'),
        createPageViaApi(recipientToken, `${PATH_PREFIX}p-c`, '# c'),
      ]);
      for (const p of pages) {
        await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: p._id });
      }

      const first = await request(app).get('/api/notifications').set(authHeaders(recipientToken)).query({ limit: 2, offset: 0 });
      expect(first.status).toBe(200);
      expect(first.body.notifications).toHaveLength(2);
      expect(first.body.pager).toEqual({ prev: null, next: 2, offset: 0 });

      const second = await request(app).get('/api/notifications').set(authHeaders(recipientToken)).query({ limit: 2, offset: 2 });
      expect(second.status).toBe(200);
      expect(second.body.notifications).toHaveLength(1);
      expect(second.body.pager).toEqual({ prev: 0, next: null, offset: 2 });
    });

    it('does not return notifications addressed to other users', async () => {
      const page = await createPageViaApi(recipientToken, `${PATH_PREFIX}private`, '# secret');
      await seedNotification({ recipient: actor._id, actor: recipient._id, pageId: page._id });

      const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      expect(res.body.notifications).toEqual([]);
    });
  });

  describe('fields read for the list', () => {
    const openPage = async (suffix: string, patch: Record<string, unknown>) => {
      const page = await createPageViaApi(actorToken, `${PATH_PREFIX}fields-${suffix}`, `# ${suffix}`);
      await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(page._id) }, { $set: patch });
      return page;
    };

    it('answers each page state and a deleted actor in full, reading only the fields the answer is built from', async () => {
      const pages = {
        published: await openPage('public', { grant: 1 }),
        owner: await openPage('private', { grant: 4, grantedUsers: [actor._id] }),
        draft: await openPage('draft', { status: 'draft' }),
        deleted: await openPage('trashed', { status: 'deleted' }),
      };
      const gone = await createTestUser({ name: 'Notif Fields Gone', username: 'honoNotifFieldsGone', email: 'hono-notif-fields-gone@example.com' });
      const User = crowi.model('User');
      const base = Date.now();
      let offset = 0;
      for (const page of Object.values(pages)) {
        await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page._id, createdAt: new Date(base + offset++ * 1000) });
      }
      await seedNotification({
        recipient: recipient._id,
        actor: gone.user._id,
        pageId: pages.published._id,
        action: 'LIKE',
        createdAt: new Date(base + 10_000),
      });
      await User.collection.updateOne({ _id: gone.user._id }, { $set: { status: User.STATUS_DELETED } });

      let body: { notifications: Array<Record<string, any>> } = { notifications: [] };
      let ops: MongoOp[] = [];
      try {
        ops = await recordMongoOps(async () => {
          const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
          expect(res.status).toBe(200);
          body = res.body;
        });
      } finally {
        await User.collection.deleteOne({ _id: gone.user._id });
      }

      const storedActor = (await User.findById(actor._id))!;
      const actorPublic = {
        _id: String(actor._id),
        id: String(actor._id),
        username: 'honoNotifActor',
        name: 'Notif Actor',
        email: 'hono-notif-actor@example.com',
        image: storedActor.image ?? null,
        introduction: storedActor.introduction ?? '',
        createdAt: storedActor.createdAt.toISOString(),
        admin: false,
        status: storedActor.status,
      };
      // Newest first: the LIKE, then the trashed, draft, owner-only and public pages.
      const publishedRef = { _id: pages.published._id, path: pages.published.path, status: 'published' };
      expect(body.notifications.map((n) => n.target)).toEqual([publishedRef, REDACTED_TARGET, REDACTED_TARGET, REDACTED_TARGET, publishedRef]);
      expect(body.notifications.map((n) => n.user)).toEqual(Array(5).fill(String(recipient._id)));
      expect(body.notifications[0].actionUsers[0]).toMatchObject({ _id: String(gone.user._id), name: '', username: '', email: '', deleted: true });
      expect(body.notifications[4].actionUsers).toEqual([actorPublic]);

      const reads = (collection: string) => ops.filter((op) => op.collection === collection && op.method === 'find');
      expect(reads('activities').map((op) => projectionOf(op).filter((key) => key !== '_id'))).toEqual([['user']]);
      const userReads = reads('users').filter((op) => JSON.stringify(op.args[0]).includes(String(gone.user._id)));
      expect(userReads).toHaveLength(1);
      expect(projectionOf(userReads[0]).sort()).toEqual(['admin', 'createdAt', 'email', 'image', 'introduction', 'name', 'status', 'username']);
    });
  });

  describe('target redaction at response time', () => {
    describe('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', () => {
      describe('redacts the target of a notification whose page the recipient can no longer read or that no longer exists', () => {
        it('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', async () => {
          const readable = await createPageViaApi(actorToken, `${PATH_PREFIX}redact-readable`, '# readable');
          const tightened = await createPageViaApi(actorToken, `${PATH_PREFIX}redact-tightened`, '# tightened');
          const gone = await createPageViaApi(actorToken, `${PATH_PREFIX}redact-gone`, '# gone');
          const base = Date.now();
          const nReadable = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: readable._id, createdAt: new Date(base) });
          const nTightened = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: tightened._id, createdAt: new Date(base + 1000) });
          const nGone = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: gone._id, createdAt: new Date(base + 2000) });
          await makeUnreadableToRecipient(tightened._id);
          await crowi.model('Page').collection.deleteOne({ _id: new Types.ObjectId(gone._id) });

          const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));

          expect(res.status).toBe(200);
          expect(res.body.notifications.map((n: { _id: string }) => n._id)).toEqual([
            nGone._id.toString(),
            nTightened._id.toString(),
            nReadable._id.toString(),
          ]);
          const [goneRow, tightenedRow, readableRow] = res.body.notifications;
          expect(goneRow.target).toEqual(REDACTED_TARGET);
          expect(tightenedRow.target).toEqual(REDACTED_TARGET);
          expect(readableRow.target).toEqual({ _id: readable._id, path: readable.path, status: expect.any(String) });
          // Everything but the page reference is still returned for a redacted row.
          expect(tightenedRow).toMatchObject({
            user: recipient._id.toString(),
            targetModel: 'Page',
            action: 'COMMENT',
            status: 'UNREAD',
            createdAt: new Date(base + 1000).toISOString(),
          });
          expect(tightenedRow.actionUsers.map((u: { _id: string }) => u._id)).toEqual([actor._id.toString()]);
        });
      });

      describe('redacts the target of a private page that names no creator even though the recipient is listed on it', () => {
        it('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', async () => {
          const creatorless = await createPageViaApi(actorToken, `${PATH_PREFIX}redact-creatorless`, '# creatorless');
          const seeded = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: creatorless._id });
          await crowi
            .model('Page')
            .collection.updateOne({ _id: new Types.ObjectId(creatorless._id) }, { $set: { grant: 2, grantedUsers: [recipient._id] }, $unset: { creator: '' } });

          const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
          expect(res.status).toBe(200);
          const row = res.body.notifications.find((n: { _id: string }) => n._id === seeded._id.toString());
          expect(row.target).toEqual(REDACTED_TARGET);
          expect(row.action).toBe('COMMENT');
        });
      });

      describe('redacts the target on open as well', () => {
        it('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', async () => {
          const tightened = await createPageViaApi(actorToken, `${PATH_PREFIX}redact-open`, '# open');
          const seeded = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: tightened._id, status: 'UNOPENED' });
          await makeUnreadableToRecipient(tightened._id);

          const res = await request(app).post(`/api/notifications/${seeded._id.toString()}/open`).set(authHeaders(recipientToken));

          expect(res.status).toBe(200);
          expect(res.body.notification.status).toBe('OPENED');
          expect(res.body.notification.target).toEqual(REDACTED_TARGET);
          expect(res.body.notification.action).toBe('COMMENT');
          expect(res.body.notification.actionUsers[0]._id).toBe(actor._id.toString());

          const goneNotification = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: new Types.ObjectId(), status: 'UNOPENED' });
          const orphaned = await request(app).post(`/api/notifications/${goneNotification._id.toString()}/open`).set(authHeaders(recipientToken));
          expect(orphaned.status).toBe(200);
          expect(orphaned.body.notification.target).toEqual(REDACTED_TARGET);
        });
      });

      describe('keeps the pager based on the unredacted row count', () => {
        it('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', async () => {
          const base = Date.now();
          for (let i = 0; i < 3; i++) {
            const page = await createPageViaApi(actorToken, `${PATH_PREFIX}pager-${i}`, `# ${i}`);
            await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page._id, createdAt: new Date(base + i * 1000) });
            // The two newest are the ones the recipient can no longer read.
            if (i > 0) await makeUnreadableToRecipient(page._id);
          }

          const first = await request(app).get('/api/notifications').set(authHeaders(recipientToken)).query({ limit: 2, offset: 0 });
          expect(first.status).toBe(200);
          expect(first.body.notifications).toHaveLength(2);
          expect(first.body.notifications.map((n: { target: unknown }) => n.target)).toEqual([REDACTED_TARGET, REDACTED_TARGET]);
          expect(first.body.pager).toEqual({ prev: null, next: 2, offset: 0 });

          const second = await request(app).get('/api/notifications').set(authHeaders(recipientToken)).query({ limit: 2, offset: 2 });
          expect(second.status).toBe(200);
          expect(second.body.notifications).toHaveLength(1);
          expect(second.body.notifications[0].target).toEqual({ _id: expect.any(String), path: `${PATH_PREFIX}pager-0`, status: expect.any(String) });
          expect(second.body.pager).toEqual({ prev: 0, next: null, offset: 2 });
        });
      });

      describe('redacts every target instead of answering 500 when response-time authorization throws', () => {
        it('D-4(5)のreadableTargetIdsによるcreator欠損非公開Pageのtarget redaction、正常target・失敗時応答維持', async () => {
          const pageA = await createPageViaApi(actorToken, `${PATH_PREFIX}throw-a`, '# a');
          const pageB = await createPageViaApi(actorToken, `${PATH_PREFIX}throw-b`, '# b');
          const nA = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: pageA._id, createdAt: new Date(Date.now() - 1000) });
          await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: pageB._id, createdAt: new Date() });
          jest.spyOn(authorizationRead, 'authorizePagesRead').mockRejectedValue(new Error('authorization unavailable'));

          const list = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
          expect(list.status).toBe(200);
          expect(list.body.notifications).toHaveLength(2);
          for (const row of list.body.notifications) {
            expect(row.target).toEqual(REDACTED_TARGET);
            expect(row.action).toBe('COMMENT');
            expect(row.actionUsers[0]._id).toBe(actor._id.toString());
            expect(typeof row.createdAt).toBe('string');
          }

          const opened = await request(app).post(`/api/notifications/${nA._id.toString()}/open`).set(authHeaders(recipientToken));
          expect(opened.status).toBe(200);
          expect(opened.body.notification.target).toEqual(REDACTED_TARGET);
          expect(opened.body.notification.status).toBe('OPENED');
        });
      });
    });
  });

  describe('feed notifications', () => {
    it('names a feed the recipient can see, redacts one they cannot, and leaves page notifications as they were', async () => {
      const Notification = crowi.model('Notification');
      const Feed = crowi.model('Feed');
      await Notification.deleteMany({ user: recipient._id });
      const definition = { schemaVersion: 1, match: [], sort: { by: 'updatedAt', dir: 'desc' } };
      const feedOf = (ownerId: Types.ObjectId, visibility: string, name: string) => Feed.create({ ownerId, visibility, name, definition });
      const [shared, own, hidden] = await Promise.all([
        feedOf(actor._id, 'workspace', 'Shared'),
        feedOf(recipient._id, 'private', 'Mine'),
        feedOf(actor._id, 'private', 'Theirs'),
      ]);
      const base = Date.now();
      const targets = [shared, own, hidden, { _id: new Types.ObjectId() }];
      for (const [index, feed] of targets.entries()) {
        await Notification.createFeedDigest({
          user: recipient._id,
          feedId: String(feed._id),
          itemCount: index + 1,
          truncated: false,
          createdAt: new Date(base - index * 1000),
        });
      }
      const page = await createPageViaApi(actorToken, `${PATH_PREFIX}feed-mix`, '# page');
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page._id, createdAt: new Date(base - 60_000) });

      const res = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      const hiddenRef = { _id: '', name: '' };
      expect(res.body.notifications.map((n: { target: unknown }) => n.target)).toEqual([
        { _id: String(shared._id), name: 'Shared' },
        { _id: String(own._id), name: 'Mine' },
        hiddenRef,
        hiddenRef,
        { _id: page._id, path: page.path, status: 'published' },
      ]);
      expect(res.body.notifications[0]).toMatchObject({ targetModel: 'Feed', action: 'FEED', itemCount: 1, truncated: false, actionUsers: [] });
      expect(res.body.notifications[4]).not.toHaveProperty('itemCount');

      const opened = await request(app).post(`/api/notifications/${res.body.notifications[2]._id}/open`).set(authHeaders(recipientToken));
      expect(opened.status).toBe(200);
      expect(opened.body.notification).toMatchObject({ status: 'OPENED', target: hiddenRef });

      // The web picks where to go from this response, so a visible feed has to be named here too.
      const openedShared = await request(app).post(`/api/notifications/${res.body.notifications[0]._id}/open`).set(authHeaders(recipientToken));
      expect(openedShared.status).toBe(200);
      expect(openedShared.body.notification).toMatchObject({ status: 'OPENED', target: { _id: String(shared._id), name: 'Shared' } });
      await Promise.all([Notification.deleteMany({ user: recipient._id }), Feed.deleteMany({ _id: { $in: [shared._id, own._id, hidden._id] } })]);
    });
  });

  describe('POST /api/notifications/read', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).post('/api/notifications/read');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('opens every unread and unopened notification of the current user and returns { ok: true }', async () => {
      const page1 = await createPageViaApi(recipientToken, `${PATH_PREFIX}r1`, '# r1');
      const page2 = await createPageViaApi(recipientToken, `${PATH_PREFIX}r2`, '# r2');
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page1._id, status: 'UNREAD' });
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page2._id, status: 'UNOPENED' });
      await seedNotification({ recipient: actor._id, actor: recipient._id, pageId: page1._id, status: 'UNREAD' });

      const res = await request(app).post('/api/notifications/read').set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });

      const Notification = crowi.model('Notification');
      const mine = await Notification.find({ user: recipient._id }).lean();
      expect(mine.map((row) => row.status)).toEqual(['OPENED', 'OPENED']);

      const otherUnread = await Notification.countDocuments({ user: actor._id, status: 'UNREAD' });
      expect(otherUnread).toBe(1);
    });
  });

  describe('POST /api/notifications/:id/open', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).post(`/api/notifications/${new Types.ObjectId().toString()}/open`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 for a malformed id', async () => {
      const res = await request(app).post('/api/notifications/not-an-objectid/open').set(authHeaders(recipientToken));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 404 for a non-existent id', async () => {
      const res = await request(app).post(`/api/notifications/${new Types.ObjectId().toString()}/open`).set(authHeaders(recipientToken));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOTIFICATION_NOT_FOUND');
    });

    it('returns 404 when opening another user notification (no leakage)', async () => {
      const page = await createPageViaApi(recipientToken, `${PATH_PREFIX}foreign`, '# foreign');
      const foreign = await seedNotification({ recipient: actor._id, actor: recipient._id, pageId: page._id });

      const res = await request(app).post(`/api/notifications/${foreign._id.toString()}/open`).set(authHeaders(recipientToken));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOTIFICATION_NOT_FOUND');

      const Notification = crowi.model('Notification');
      const reloaded = await Notification.findById(foreign._id);
      expect(reloaded?.status).toBe('UNREAD');
    });

    it('transitions the notification to OPENED and returns the populated notification', async () => {
      const page = await createPageViaApi(recipientToken, `${PATH_PREFIX}open`, '# open');
      const seeded = await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page._id, status: 'UNOPENED' });

      const res = await request(app).post(`/api/notifications/${seeded._id.toString()}/open`).set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      expect(res.body.notification._id).toBe(seeded._id.toString());
      expect(res.body.notification.status).toBe('OPENED');
      expect(res.body.notification.target._id).toBe(page._id);
      expect(res.body.notification.actionUsers[0]._id).toBe(actor._id.toString());
    });
  });

  describe('feed notifications of a restricted feed', () => {
    const REDACTED_FEED = { _id: '', name: '' };
    const feeds = {} as Record<'direct' | 'role' | 'hidden', { id: string; notification: string }>;

    beforeEach(async () => {
      const role = await makeRole(crowi, 'bell-team');
      await joinRole(crowi, role, recipient._id);
      const Feed = crowi.model('Feed');
      for (const [name, sharedWith] of [
        ['direct', { userIds: [recipient._id], roleIds: [] }],
        ['role', { userIds: [], roleIds: [role] }],
        ['hidden', { userIds: [actor._id], roleIds: [] }],
      ] as const) {
        const feed = await Feed.create({
          ownerId: actor._id,
          name,
          visibility: 'restricted',
          sharedWith,
          definition: { schemaVersion: 1, match: [{ field: 'depth', max: 2 }], sort: { by: 'updatedAt', dir: 'desc' } },
        });
        const feedId = String(feed._id);
        const row = await crowi.model('Notification').createFeedDigest({ user: recipient._id, feedId, itemCount: 1, truncated: false, createdAt: new Date() });
        feeds[name] = { id: feedId, notification: String(row._id) };
      }
    });

    afterEach(async () => {
      await crowi.model('Feed').deleteMany({ ownerId: actor._id });
    });

    const named = (name: 'direct' | 'role') => ({ _id: feeds[name].id, name });
    const expectTargets = async (expected: Record<'direct' | 'role' | 'hidden', object>) => {
      const list = await request(app).get('/api/notifications').set(authHeaders(recipientToken));
      expect(list.status).toBe(200);
      const listed = new Map(list.body.notifications.map((n: { _id: string; target: object }) => [n._id, n.target]));
      for (const name of ['direct', 'role', 'hidden'] as const) {
        expect(listed.get(feeds[name].notification)).toEqual(expected[name]);
        const opened = await request(app).post(`/api/notifications/${feeds[name].notification}/open`).set(authHeaders(recipientToken));
        expect([opened.status, opened.body.notification.target]).toEqual([200, expected[name]]);
      }
    };

    it('names the feeds shared with the recipient, directly or through a Role, in the list and on open', async () => {
      await asModelAuthority(() => expectTargets({ direct: named('direct'), role: named('role'), hidden: REDACTED_FEED }));
    });

    it('matches no stored Role without the policy model', async () => {
      await expectTargets({ direct: named('direct'), role: REDACTED_FEED, hidden: REDACTED_FEED });
    });
  });

  describe('GET /api/notifications/status', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/notifications/status');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 0 when there are no unread notifications', async () => {
      const res = await request(app).get('/api/notifications/status').set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: 0 });
    });

    it('counts only UNREAD notifications for the current user', async () => {
      const page1 = await createPageViaApi(recipientToken, `${PATH_PREFIX}c1`, '# c1');
      const page2 = await createPageViaApi(recipientToken, `${PATH_PREFIX}c2`, '# c2');
      const page3 = await createPageViaApi(recipientToken, `${PATH_PREFIX}c3`, '# c3');
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page1._id, status: 'UNREAD' });
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page2._id, status: 'UNOPENED' });
      await seedNotification({ recipient: recipient._id, actor: actor._id, pageId: page3._id, status: 'OPENED' });
      await seedNotification({ recipient: actor._id, actor: recipient._id, pageId: page1._id, status: 'UNREAD' });

      const res = await request(app).get('/api/notifications/status').set(authHeaders(recipientToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: 1 });

      const otherRes = await request(app).get('/api/notifications/status').set(authHeaders(actorToken));
      expect(otherRes.status).toBe(200);
      expect(otherRes.body).toEqual({ count: 1 });
    });
  });

  describe('permission-change proposals', () => {
    let admin: { _id: Types.ObjectId };
    let adminToken: string;

    beforeAll(async () => {
      const created = await createTestUser({ name: 'Notif Admin', username: 'honoNotifAdmin', email: 'hono-notif-admin@example.com' });
      admin = created.user;
      adminToken = created.accessToken;
    });

    beforeEach(async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await crowi.model('User').collection.updateOne({ _id: admin._id }, { $set: { admin: true } });
    });

    afterEach(async () => {
      setRequestAuthorityForTests(crowi, null);
      await clearCollections('accesschangeplans', 'authorizationoperations', 'userauthorizationstates', 'rolememberships');
      await collectionOf('pages').deleteMany({ path: { $regex: '^/authz-notif' } });
      await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
      await collectionOf('notifications').deleteMany({ user: admin._id });
      await resetNonRootPolicies();
    });

    const roleCreate = (displayName = `notif role ${planSeq++}`): AccessChangeCommand => ({ kind: 'role.create', values: { displayName } });
    const list = async (query: Record<string, string> = { includeAccessChanges: 'true' }) => {
      const res = await request(app).get('/api/notifications').set(authHeaders(adminToken)).query(query);
      expect(res.status).toBe(200);
      return res.body.notifications;
    };
    const count = async (query: Record<string, string> = { includeAccessChanges: 'true' }) => {
      const res = await request(app).get('/api/notifications/status').set(authHeaders(adminToken)).query(query);
      expect(res.status).toBe(200);
      return res.body.count;
    };

    it('leaves proposals out of the list and the count unless asked for, and refuses another value', async () => {
      await proposeByToken(admin._id, roleCreate());

      expect(await list({})).toEqual([]);
      expect(await list({ includeAccessChanges: 'false' })).toEqual([]);
      expect(await count({})).toBe(0);
      expect(await list()).toHaveLength(1);
      expect(await count()).toBe(1);
      expect((await request(app).get('/api/notifications').set(authHeaders(adminToken)).query({ includeAccessChanges: 'yes' })).status).toBe(400);
    });

    it('pages over the rows the caller gets, without the proposals it did not ask for', async () => {
      const page = await createPageViaApi(adminToken, `${PATH_PREFIX}mixed`, '# mixed');
      await seedNotification({ recipient: admin._id, actor: actor._id, pageId: page._id, createdAt: new Date(Date.now() - 60_000) });
      await proposeByToken(admin._id, roleCreate());

      expect((await list({ limit: '1' })).map((n: { action: string }) => n.action)).toEqual(['COMMENT']);
      expect((await list({ limit: '1', includeAccessChanges: 'true' })).map((n: { action: string }) => n.action)).toEqual(['ACCESS_CHANGE']);
      expect(await count()).toBe(2);
      expect(await count({})).toBe(1);
    });

    it('describes a proposal row, hides Role and member names from someone no longer an admin, and opens it the same way', async () => {
      const roleName = `notif named ${planSeq++}`;
      const roleId = await makeRole(crowi);
      const member = await makeUser(crowi);
      const gone = await makeUser(crowi);
      const created = await proposeByToken(admin._id, roleCreate(roleName));
      await proposeByToken(admin._id, { kind: 'membership.add', roleId: hexOf(roleId), userId: hexOf(member._id) });
      await joinRole(crowi, roleId, gone._id);
      await proposeByToken(admin._id, { kind: 'membership.remove', roleId: hexOf(roleId), userId: hexOf(gone._id) });
      await collectionOf('users').updateOne({ _id: gone._id }, { $set: { status: crowi.model('User').STATUS_DELETED } });

      const [removed, added, role] = await list();
      expect(role).toMatchObject({ targetModel: 'AccessChangePlan', action: 'ACCESS_CHANGE', status: 'UNREAD', target: REDACTED_TARGET, actionUsers: [] });
      expect(role.accessChange).toEqual({
        planId: created.planId,
        kind: 'role.create',
        state: 'proposed',
        expiresAt: created.expiresAt,
        path: null,
        roleName,
        userName: null,
        userDeleted: false,
      });
      expect(added.accessChange).toMatchObject({ kind: 'membership.add', roleName: expect.any(String), userName: expect.any(String), userDeleted: false });
      expect(removed.accessChange).toMatchObject({ kind: 'membership.remove', userName: null, userDeleted: true });

      await crowi.model('User').collection.updateOne({ _id: admin._id }, { $set: { admin: false } });
      const hidden = await list();
      expect(hidden).toHaveLength(3);
      for (const row of hidden) expect(row.accessChange).toMatchObject({ path: null, roleName: null, userName: null, userDeleted: false });

      const opened = await request(app).post(`/api/notifications/${role._id}/open`).set(authHeaders(adminToken));
      expect(opened.status).toBe(200);
      expect(opened.body.notification.status).toBe('OPENED');
      expect(opened.body.notification.accessChange).toMatchObject({ planId: created.planId, roleName: null });
    });

    it('names a page only to a reader who may read it now, and lists the row even when the decision fails', async () => {
      const pageId = newId();
      const path = `/authz-notif-${planSeq++}`;
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('linkClaimant', '*', 'read')], {
        kind: 'page',
        anchorPageId: pageId,
      });
      await pageUnder(head, { _id: pageId, path });
      await proposeByToken(admin._id, {
        kind: 'page-policy.replace',
        pageId: hexOf(pageId),
        bindings: [{ principalType: 'user', principalId: hexOf(admin._id), level: 'manage' }],
      });
      expect((await list())[0].accessChange).toMatchObject({ kind: 'page-policy.replace', path });

      const decision = jest.spyOn(authorizationRead, 'authorizePageRead').mockResolvedValue('deny-hidden');
      expect((await list())[0].accessChange).toMatchObject({ path: null });
      decision.mockRejectedValue(new Error('authorization unavailable'));
      expect((await list())[0].accessChange).toMatchObject({ kind: 'page-policy.replace', path: null, state: 'proposed' });
    });

    it('names a page following the default to its owner and to whoever the default lets read, and to nobody it refuses', async () => {
      const root = (await readPolicyByScope(crowi, { kind: 'root' }))!;
      const setRoot = async (bindings: ReturnType<typeof binding>[]) => {
        const current = (await readPolicyByScope(crowi, { kind: 'root' }))!;
        const validated = await validatePageAccessBindings(crowi, bindings);
        if (validated.kind !== 'ok') throw new Error('bindings');
        const snapshot = await createConfirmedSnapshot(crowi, {
          policyId: current._id,
          policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
          ownerOperationId: newId(),
          expectedHeadRevision: current.headRevision,
          bindings: validated.bindings,
          scope: { kind: 'root' },
        });
        if (snapshot.kind !== 'complete') throw new Error(snapshot.kind);
        expect(await swapHead(crowi, current._id, current.headRevision, snapshot.ref)).toBe('ok');
      };
      const everyone = (await readEveryoneRole(crowi))!._id;
      const other = await makeUser(crowi);
      const otherName = (await crowi.model('User').findById(other._id).select('username').lean<{ username: string }>())!.username;
      const own = await pageUnder(root, { path: '/user/honoNotifAdmin' });
      const theirs = await pageUnder(root, { path: `/user/${otherName}` });
      await enableArmsForTest('page-marker-producers');
      crowi.authorizationInvalidation = { publish: async () => undefined } as never;
      try {
        await setRoot([binding('role', everyone, 'manage')]);
        for (const username of ['honoNotifAdmin', otherName]) expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
        for (const pageId of [own, theirs]) {
          await proposeByToken(admin._id, {
            kind: 'page-policy.replace',
            pageId: hexOf(pageId),
            bindings: [{ principalType: 'user', principalId: hexOf(admin._id), level: 'manage' }],
          });
        }
        const paths = async () => (await list()).map((n: { accessChange: { path: string | null } }) => n.accessChange.path).sort();
        expect(await paths()).toEqual(['/user/honoNotifAdmin', `/user/${otherName}`].sort());

        await setRoot([binding('role', everyone, 'manage'), binding('user', admin._id, 'none')]);
        expect(await paths()).toEqual(['/user/honoNotifAdmin', null].sort());
      } finally {
        await setRoot([binding('role', everyone, 'manage')]);
        crowi.authorizationInvalidation = null;
        await resetArmsForTest();
        await collectionOf('pages').deleteMany({ _id: { $in: [own, theirs] } });
      }
    });

    it('counts a proposal only while it waits for approval', async () => {
      const plan = await proposeByToken(admin._id, roleCreate());
      const row = { _id: new Types.ObjectId(plan.planId) };
      expect(await count()).toBe(1);
      for (const state of ['executing', 'completed', 'failed', 'rejected', 'stale', 'expired']) {
        await collectionOf('accesschangeplans').updateOne(row, { $set: { state } });
        expect([state, await count()]).toEqual([state, 0]);
      }
      // Past its expiry but never written as expired.
      await collectionOf('accesschangeplans').updateOne(row, { $set: { state: 'proposed', expiresAt: new Date(Date.now() - 1000) } });
      expect(await count()).toBe(0);
      const [listed] = await list();
      expect(listed.accessChange.state).toBe('expired');
    });

    it('ticks the proposer when a proposal is approved, rejected or turns stale', async () => {
      const dispatcher = createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
      const rejected = await proposeByToken(admin._id, roleCreate());
      const approved = await proposeByToken(admin._id, roleCreate());
      const stale = await proposeByToken(admin._id, roleCreate());
      const emit = jest.spyOn(crowi.event('Notification'), 'emit');
      const ticked = () => emit.mock.calls.some(([name, user]) => name === 'update' && String(user) === String(admin._id));

      expect(await rejectAccessChange(crowi, webPrincipal(admin._id), await planDocOf(rejected.planId), { digest: rejected.digest })).toMatchObject({
        state: 'rejected',
      });
      expect(ticked()).toBe(true);

      const reviewed = await reviewAccessChange(crowi, webPrincipal(admin._id), await planDocOf(approved.planId));
      if (reviewed instanceof AccessChangeRefusal) throw new Error(`refused: ${reviewed.code}`);
      emit.mockClear();
      const result = await approveAccessChange(
        crowi,
        webPrincipal(admin._id),
        await planDocOf(approved.planId),
        { digest: reviewed.digest, reviewId: reviewed.reviewId, acknowledgements: reviewed.requiredAcknowledgements },
        dispatcher,
      );
      expect(result).not.toBeInstanceOf(AccessChangeRefusal);
      expect(ticked()).toBe(true);

      emit.mockClear();
      jest.spyOn(accessChangeExecution, 'reevaluateAccessChange').mockResolvedValue({ kind: 'stale', reason: 'evidence-changed' });
      expect(await reviewAccessChange(crowi, webPrincipal(admin._id), await planDocOf(stale.planId))).toMatchObject({ code: 'PLAN_STALE' });
      expect(ticked()).toBe(true);
      expect(await count()).toBe(0);
    });
  });
});

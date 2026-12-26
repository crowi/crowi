import { Types } from 'mongoose';
import { clearCollections, hexOf, insertRawPage } from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * The Activity and notification side of a like and an unlike over HTTP: what is saved, who is notified, and which
 * Activities and notification references an unlike removes.
 */
describe('page like and unlike side effects over HTTP', () => {
  type Tester = Awaited<ReturnType<typeof createTestUser>>;
  let liker: Tester;
  let watcher: Tester;
  let ignorer: Tester;
  let other: Tester;
  let pageId: Types.ObjectId;
  const Activity = () => crowi.model('Activity');
  const Notification = () => crowi.model('Notification');
  const Like = () => crowi.model('Like');

  const like = (token: string, path = '/api/pages/like') =>
    request(app)
      .post(path)
      .set(authHeaders(token))
      .send({ page_id: hexOf(pageId) });
  const likeActivities = () => Activity().find({ target: pageId, action: 'LIKE', user: liker.user._id }).lean();
  const likeNotifications = () => Notification().find({ target: pageId, action: 'LIKE' }).lean();

  beforeAll(async () => {
    await Like().ensureUniqueIndex();
    [liker, watcher, ignorer, other] = await Promise.all(
      ['liker', 'watcher', 'ignorer', 'other'].map((name) =>
        createTestUser({ name: `LikeWrite ${name}`, username: `likewrite${name}`, email: `likewrite-${name}@example.com` }),
      ),
    );
  });

  beforeEach(async () => {
    pageId = await insertRawPage({ status: 'published', grant: 1, creator: other.user._id, redirectTo: null });
    await crowi.model('Watcher').collection.insertMany([
      { user: watcher.user._id, target: pageId, targetModel: 'Page', status: 'WATCH' },
      { user: ignorer.user._id, target: pageId, targetModel: 'Page', status: 'IGNORE' },
      { user: liker.user._id, target: pageId, targetModel: 'Page', status: 'WATCH' },
    ] as never);
  });

  afterEach(async () => {
    await crowi.drainSideEffects();
    jest.restoreAllMocks();
    await clearCollections('pages');
    await Promise.all(['Like', 'Watcher', 'Activity', 'Notification'].map((name) => crowi.model(name as 'Like').deleteMany({})));
  });

  it('a new like saves one Activity targeting the page id and notifies only the readable watchers, after the response', async () => {
    const res = await like(liker.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.page.isLiked).toBe(true);
    expect(res.body.page.likerCount).toBe(1);
    await crowi.drainSideEffects();

    const activities = await likeActivities();
    expect(activities).toHaveLength(1);
    expect(activities[0].target).toBeInstanceOf(Types.ObjectId);
    expect((await likeNotifications()).map((row) => String(row.user))).toEqual([String(watcher.user._id)]);
  });

  it('a retried like neither saves a second Activity nor notifies again', async () => {
    await like(liker.accessToken);
    await crowi.drainSideEffects();
    const again = await like(liker.accessToken);
    await crowi.drainSideEffects();
    expect(again.status).toBe(200);
    expect(await likeActivities()).toHaveLength(1);
    expect(await likeNotifications()).toHaveLength(1);
  });

  it('an unlike deletes every LIKE Activity of the actor for the page and every notification reference to them', async () => {
    // An extra Activity in the form this version writes: same user, same page, target an ObjectId, notified too.
    const extra = await Activity().createByPageLike({ _id: pageId }, liker.user);
    await crowi.drainSideEffects();
    expect(await likeNotifications()).toHaveLength(1);
    await like(liker.accessToken);
    await crowi.drainSideEffects();
    expect(await likeActivities()).toHaveLength(2);

    const emitted: string[] = [];
    const emit = crowi.event('Activity').emit.bind(crowi.event('Activity'));
    jest.spyOn(crowi.event('Activity'), 'emit').mockImplementation(((name: string, activity: { _id: Types.ObjectId }) => {
      if (name === 'remove') emitted.push(String(activity._id));
      return emit(name, activity);
    }) as never);

    const res = await like(liker.accessToken, '/api/pages/unlike');
    expect(res.status).toBe(200);
    expect(res.body.page.isLiked).toBe(false);
    expect(emitted).toHaveLength(2);
    expect(emitted).toContain(String(extra._id));
    await crowi.drainSideEffects();

    expect(await likeActivities()).toEqual([]);
    expect(await likeNotifications()).toEqual([]);
  });

  it('an unlike keeps the other actors in a shared notification row and leaves a 2.0 embedded-target LIKE alone', async () => {
    const embedded = await Activity().collection.insertOne({
      user: liker.user._id,
      targetModel: 'Page',
      target: { _id: pageId, path: '/old' },
      action: 'LIKE',
      createdAt: new Date(),
    } as never);
    await like(other.accessToken);
    await like(liker.accessToken);
    await crowi.drainSideEffects();
    const watcherRow = async () => (await likeNotifications()).find((row) => String(row.user) === String(watcher.user._id));
    expect((await watcherRow())?.activities).toHaveLength(2);

    const res = await like(liker.accessToken, '/api/pages/unlike');
    expect(res.status).toBe(200);
    await crowi.drainSideEffects();

    expect((await watcherRow())?.activities).toHaveLength(1);
    expect(await Activity().countDocuments({ _id: embedded.insertedId })).toBe(1);
  });

  it('an unlike that removed no row announces nothing and deletes nothing', async () => {
    const emit = jest.spyOn(crowi.event('Activity'), 'emit');
    const res = await like(liker.accessToken, '/api/pages/unlike');
    expect(res.status).toBe(200);
    expect(emit.mock.calls.filter(([name]) => name === 'remove')).toEqual([]);
  });

  it('a failing Activity save or removal does not fail the like or unlike', async () => {
    jest.spyOn(Activity(), 'createLikeForService').mockRejectedValueOnce(new Error('activity store down'));
    const liked = await like(liker.accessToken);
    expect(liked.status).toBe(200);
    expect(liked.body.page.isLiked).toBe(true);

    jest.spyOn(Activity(), 'find').mockRejectedValueOnce(new Error('activity store down'));
    const unliked = await like(liker.accessToken, '/api/pages/unlike');
    expect(unliked.status).toBe(200);
    expect(unliked.body.page.isLiked).toBe(false);
  });

  it('answers an unexpected failure with the fixed 500 body and nosniff on all three routes', async () => {
    jest.spyOn(Like(), 'add').mockRejectedValueOnce(new Error('like store down'));
    const failedLike = await like(liker.accessToken);
    await like(liker.accessToken);
    jest.spyOn(crowi.model('Seen'), 'getCountsByPageIds').mockRejectedValueOnce(new Error('populate down'));
    const failedUnlike = await like(liker.accessToken, '/api/pages/unlike');
    jest.spyOn(crowi.model('Watcher'), 'watchByPageId').mockRejectedValueOnce(new Error('watcher store down'));
    const failedWatch = await request(app)
      .put('/api/pages/watch')
      .set(authHeaders(liker.accessToken))
      .send({ page_id: hexOf(pageId), watching: true });

    for (const res of [failedLike, failedUnlike, failedWatch]) {
      expect(res.status).toBe(500);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(JSON.stringify(res.body)).not.toMatch(/store down|populate down/);
    }
  });
});

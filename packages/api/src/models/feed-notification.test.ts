import { Types } from 'mongoose';
import { createMongooseFeedNotificationRepository } from 'src/repository/mongoose/feed-notification-repository';
import { crowi } from 'src/test/setup';

const newId = () => new Types.ObjectId().toHexString();

describe('FeedNotification', () => {
  const repository = () => createMongooseFeedNotificationRepository(crowi.model('FeedNotification'));
  const channel = { id: 'C0123456', name: 'daily' };

  beforeAll(async () => {
    await crowi.model('FeedNotification').init();
  });
  beforeEach(async () => {
    await crowi.model('FeedNotification').deleteMany({});
  });

  it('stores one row per feed and adds nothing to the feed document', async () => {
    const feed = await crowi.model('Feed').create({ ownerId: new Types.ObjectId(), name: 'n', visibility: 'private', definition: { schemaVersion: 1 } });
    const feedId = feed._id.toHexString();
    const saved = await repository().saveSettings({
      feedId,
      expectedEnabled: false,
      set: { enabled: true, channel, timing: 'weekly', timeOfDay: '18:30', timeZone: 'Asia/Tokyo', content: 'title_only', pageScope: 'owner_readable' },
    });
    expect(await repository().findByFeed(feedId)).toEqual(saved);
    expect(saved).toMatchObject({ enabled: true, channel, timing: 'weekly', timeOfDay: '18:30', timeZone: 'Asia/Tokyo', cursor: null, paused: null });
    expect(Object.keys((await crowi.model('Feed').collection.findOne({ _id: feed._id })) as object).sort()).toEqual(
      ['__v', '_id', 'createdAt', 'definition', 'description', 'name', 'ownerId', 'updatedAt', 'version', 'visibility'].sort(),
    );
    await expect(crowi.model('FeedNotification').create({ feed: feed._id })).rejects.toMatchObject({ code: 11000 });
  });

  it('refuses a write whose expected enabled state is stale', async () => {
    const feedId = newId();
    await repository().saveSettings({ feedId, expectedEnabled: false, set: { enabled: true, channel } });
    expect(await repository().saveSettings({ feedId, expectedEnabled: false, set: { content: 'title_only' } })).toBeNull();
  });

  it('writes the channel visibility only while the row still points at that channel', async () => {
    const feedId = newId();
    await repository().saveSettings({ feedId, expectedEnabled: false, set: { channel: { ...channel, isPrivate: false } } });
    const write = (channelId: string) => repository().updateChannelPrivacy({ feedId, channelId, isPrivate: true, name: 'renamed' });

    expect(await write('C9999999')).toBe(false);
    expect((await repository().findByFeed(feedId))?.channel).toEqual({ ...channel, isPrivate: false });
    expect(await write(channel.id)).toBe(true);
    expect((await repository().findByFeed(feedId))?.channel).toEqual({ id: channel.id, name: 'renamed', isPrivate: true });
  });

  it('moves the cursor only from the position read, and round-trips it', async () => {
    const feedId = newId();
    await repository().saveSettings({ feedId, expectedEnabled: false, set: { enabled: true, channel } });
    const to = { updatedAt: new Date('2026-01-02T00:00:00Z'), id: newId() };
    expect(await repository().advanceCursor({ feedId, from: null, to })).toBe(true);
    expect(await repository().advanceCursor({ feedId, from: null, to })).toBe(false);
    expect((await repository().findByFeed(feedId))?.cursor).toEqual(to);
    await repository().saveSettings({ feedId, expectedEnabled: true, set: { cursor: null, enabledAt: null, enabled: false } });
    expect((await repository().findByFeed(feedId))?.cursor).toBeNull();
  });

  it('counts failures, pauses once at the limit and resumes', async () => {
    const feedId = newId();
    await repository().saveSettings({ feedId, expectedEnabled: false, set: { enabled: true, channel } });
    const at = new Date('2026-01-02T00:00:00Z');
    const fail = (permanent: boolean) =>
      repository().recordFailure({ feedId, code: 'rejected', at, permanent, pauseAfter: 2, retryNotBeforeFor: (n) => new Date(at.getTime() + n) });
    expect(await fail(false)).toEqual({ pausedNow: false });
    expect(await fail(true)).toEqual({ pausedNow: false });
    expect(await fail(true)).toEqual({ pausedNow: true });
    expect(await fail(true)).toEqual({ pausedNow: false });
    expect(await repository().findByFeed(feedId)).toMatchObject({
      consecutiveFailures: 4,
      consecutivePermanentFailures: 3,
      retryNotBefore: new Date(at.getTime() + 4),
      paused: { reason: 'failed', at },
      lastFailure: { code: 'rejected', at },
    });
    expect(await repository().resume({ feedId, now: at })).toMatchObject({
      paused: null,
      consecutiveFailures: 0,
      consecutivePermanentFailures: 0,
      lastFailure: null,
      retryNotBefore: null,
      scheduleChangedAt: at,
    });
  });

  it('allows one test send per cooldown', async () => {
    const feedId = newId();
    await repository().saveSettings({ feedId, expectedEnabled: false, set: { channel } });
    const now = new Date('2026-01-02T00:00:00Z');
    const claim = (offset: number) => repository().claimTestSend({ feedId, now: new Date(now.getTime() + offset), cooldownMs: 60_000 });
    expect(await Promise.all([claim(0), claim(0)])).toEqual(expect.arrayContaining([true, false]));
    expect(await claim(59_999)).toBe(false);
    expect(await claim(60_000)).toBe(true);
  });

  it('lists enabled unpaused rows in _id order and continues after afterId', async () => {
    await crowi.model('FeedNotification').insertMany(
      Array.from({ length: 203 }, (_, i) => ({
        feed: new Types.ObjectId(),
        enabled: i !== 201,
        paused: i === 202 ? { reason: 'failed', at: new Date() } : null,
      })),
    );
    const first = await repository().findEnabled({ afterId: null, limit: 200 });
    expect(first).toHaveLength(200);
    expect(first.map((r) => r.id)).toEqual([...first.map((r) => r.id)].sort());
    const rest = await repository().findEnabled({ afterId: first[199].id, limit: 200 });
    expect(rest).toHaveLength(1);
  });
});

import { Types } from 'mongoose';
import { createMongooseFeedNotificationPrefRepository } from 'src/repository/mongoose/feed-notification-pref-repository';
import { crowi } from 'src/test/setup';

const newId = () => new Types.ObjectId().toHexString();

describe('FeedNotificationPref', () => {
  const repository = () => createMongooseFeedNotificationPrefRepository(crowi.model('FeedNotificationPref'));

  beforeAll(async () => {
    await crowi.model('FeedNotificationPref').init();
  });

  it('stamps enabledAt on turning on, clears it on off, and ignores a repeated value', async () => {
    const [userId, feedId] = [newId(), newId()];
    const set = (enabled: boolean, at: string) => repository().setEnabled({ userId, feedId, enabled, now: new Date(at) });
    const read = () => repository().findByUserAndFeed(userId, feedId);

    await set(false, '2026-01-01T00:00:00Z');
    expect(await read()).toBeNull();
    await set(true, '2026-01-02T00:00:00Z');
    await set(true, '2026-01-03T00:00:00Z');
    expect(await read()).toMatchObject({ enabled: true, enabledAt: new Date('2026-01-02T00:00:00Z'), cursor: null });
    const to = { updatedAt: new Date('2026-01-04T00:00:00Z'), id: newId() };
    expect(await repository().advanceCursor({ userId, feedId, from: null, to })).toBe(true);
    expect((await read())?.cursor).toEqual(to);
    await set(false, '2026-01-05T00:00:00Z');
    await set(false, '2026-01-06T00:00:00Z');
    expect(await read()).toMatchObject({ enabled: false, enabledAt: null, cursor: null });
    expect(await repository().listEnabledFeedIds()).not.toContain(feedId);
    await repository().removeByFeed(feedId);
    expect(await read()).toBeNull();
  });
});

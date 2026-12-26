import { Types } from 'mongoose';
import { createMongooseFeedDeliveryRepository } from 'src/repository/mongoose/feed-delivery-repository';
import { FEED_DELIVERY_LEASE_MS, FEED_DELIVERY_RETENTION_DAYS } from 'src/service/feed-delivery-constants';
import { crowi } from 'src/test/setup';

// The current time: the TTL monitor deletes rows that finished longer ago than the retention, at any moment.
const START = new Date();
const after = (ms: number) => new Date(START.getTime() + ms);

describe('FeedDelivery', () => {
  const model = () => crowi.model('FeedDelivery');
  const repository = () => createMongooseFeedDeliveryRepository(model());
  const feedId = new Types.ObjectId().toHexString();
  const prepare = (slotKey = 's1') => repository().ensurePending({ feedId, target: 'slack', slotKey, runAt: START });

  beforeAll(async () => {
    await model().init();
  });
  beforeEach(async () => {
    await model().deleteMany({});
  });

  it('makes one row and lets one claim win under concurrency', async () => {
    await Promise.all([prepare(), prepare(), prepare()]);
    expect(await model().countDocuments({})).toBe(1);
    const claims = await Promise.all(['a', 'b', 'c'].map((leaseOwner) => repository().claimNext({ leaseOwner, now: START })));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('holds one unfinished row per feed and target, and never sends a finished slot again', async () => {
    await prepare('s1');
    await prepare('s2');
    expect(await model().countDocuments({})).toBe(1);
    await repository().ensurePending({ feedId, target: 'crowi', slotKey: 'c1', runAt: START });
    const row = await repository().claimNext({ leaseOwner: 'a', now: START });
    expect(await repository().markSent({ id: row?.id as string, leaseOwner: 'a', attempts: 1, now: START, itemCount: 2 })).toBe(true);
    await prepare(row?.slotKey);
    expect(await model().countDocuments({ target: 'slack', state: 'pending' })).toBe(0);
  });

  it('takes over an expired lease, drops the old claimant writes, and fails the exhausted row', async () => {
    await prepare();
    const first = await repository().claimNext({ leaseOwner: 'a', now: START });
    expect(await repository().claimNext({ leaseOwner: 'b', now: after(FEED_DELIVERY_LEASE_MS) })).toBeNull();
    const second = await repository().claimNext({ leaseOwner: 'b', now: after(FEED_DELIVERY_LEASE_MS + 1) });
    expect(second).toMatchObject({ id: first?.id, attempts: 2 });
    expect(await repository().markSent({ id: first?.id as string, leaseOwner: 'a', attempts: 1, now: START, itemCount: 0 })).toBe(false);
    expect(await repository().markRetry({ id: first?.id as string, leaseOwner: 'b', attempts: 2, now: START, runAt: after(60_000) })).toBe(true);
    expect(await repository().claimNext({ leaseOwner: 'c', now: after(59_999) })).toBeNull();
    const third = await repository().claimNext({ leaseOwner: 'c', now: after(60_000) });
    expect(third?.attempts).toBe(3);

    const late = after(60_000 + FEED_DELIVERY_LEASE_MS + 1);
    expect(await repository().claimNext({ leaseOwner: 'd', now: late })).toBeNull();
    expect(await repository().sweepExhausted({ now: late, limit: 20 })).toEqual([expect.objectContaining({ id: first?.id })]);
    expect(await repository().sweepExhausted({ now: late, limit: 20 })).toEqual([]);
    expect(await model().findOne({}).lean()).toMatchObject({ state: 'failed', reason: 'attempts-exhausted', finishedAt: late });
  });

  it('expires finished rows after the retention and never unfinished ones', async () => {
    const indexes = await model().collection.indexes();
    expect(indexes.find((i) => i.key.finishedAt)?.expireAfterSeconds).toBe(FEED_DELIVERY_RETENTION_DAYS * 86_400);
    await prepare();
    expect((await model().findOne({}).lean())?.finishedAt).toBeNull();
  });

  it('removes the rows of a deleted feed', async () => {
    await prepare();
    await repository().removeByFeed(feedId);
    expect(await model().countDocuments({})).toBe(0);
  });
});

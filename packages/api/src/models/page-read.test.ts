import { Types } from 'mongoose';
import { createMongoosePageReadRepository } from 'src/repository/mongoose/page-read-repository';
import { ensureReadBaseline } from 'src/service/page-read';
import { crowi } from 'src/test/setup';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('page read state storage', () => {
  const repository = () => createMongoosePageReadRepository(crowi.model('PageRead'), crowi.model('PageReadBaseline'));

  beforeAll(async () => {
    await Promise.all([crowi.model('PageRead').init(), crowi.model('PageReadBaseline').init()]);
  });

  it('fixes the baseline at the first call, seven days back, also when the first calls race', async () => {
    const userId = new Types.ObjectId().toString();
    const now = new Date('2026-05-20T12:00:00Z');
    const later = new Date(now.getTime() + DAY_MS);
    const values = await Promise.all([now, later, now, later, now].map((at) => ensureReadBaseline(repository(), userId, at)));

    expect(new Set(values.map((value) => value.getTime())).size).toBe(1);
    expect([now.getTime() - 7 * DAY_MS, later.getTime() - 7 * DAY_MS]).toContain(values[0].getTime());
    expect((await ensureReadBaseline(repository(), userId, new Date('2027-01-01T00:00:00Z'))).getTime()).toBe(values[0].getTime());
    expect(await crowi.model('PageReadBaseline').countDocuments({ user: userId })).toBe(1);
  });

  it('keeps one row per reader and page', async () => {
    const indexes = await crowi.model('PageRead').collection.indexes();
    expect(indexes).toContainEqual(expect.objectContaining({ key: { user: 1, page: 1 }, unique: true }));

    const [userId, pageId, revisionId] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()].map(String);
    const state = { userId, pageId, lastReadRevisionId: revisionId, readAt: new Date() };
    await Promise.all([repository().setReadState(state), repository().setReadState(state), repository().setReadStates({ userId, rows: [state] })]);
    expect(await crowi.model('PageRead').countDocuments({ user: userId })).toBe(1);
    expect(await repository().setReadState({ userId, pageId, lastReadRevisionId: null, readAt: null })).toMatchObject({ lastReadRevisionId: revisionId });
  });
});

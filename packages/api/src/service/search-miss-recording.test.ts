import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { crowi } from 'src/test/setup';
import {
  capSearchQuery,
  deleteSearchRecords,
  normalizeSearchQuery,
  readSearchQueryGroups,
  recordSearch,
  rescheduleSearchRecordsExpiry,
  resolveRetentionDays,
  resolveSearchRecordingSettings,
  countSearchRecords,
  SEARCH_RECORDING_ENABLED_KEY,
  SEARCH_RECORDING_RETENTION_DAYS_KEY,
} from './search-miss-recording';
import type { RecordSearchInput } from './search-miss-recording';

const DAY_MS = 86_400_000;

const input = (overrides: Partial<RecordSearchInput> = {}): RecordSearchInput => ({
  query: 'foo',
  resultCount: 0,
  source: 'web',
  preview: false,
  page: 1,
  ...overrides,
});

const configure = async (enabled: boolean, retentionDays?: number) => {
  const service = crowi.getConfigService();
  await service.saveConfigValue('crowi', SEARCH_RECORDING_ENABLED_KEY, enabled);
  if (retentionDays !== undefined) await service.saveConfigValue('crowi', SEARCH_RECORDING_RETENTION_DAYS_KEY, retentionDays);
};

const rows = () => crowi.model('SearchQueryRecord').find().sort({ createdAt: 1 }).lean();

const insertRow = (normalized: string, resultCount: number, ageDays: number, retentionDays = 90) => {
  const createdAt = new Date(Date.now() - ageDays * DAY_MS);
  return crowi.model('SearchQueryRecord').insertOne({
    query: normalized,
    normalized,
    resultCount,
    source: 'api',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + retentionDays * DAY_MS),
  });
};

describe('search-miss-recording service', () => {
  let snapshot: ConfigRow[];

  beforeAll(async () => {
    snapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('SearchQueryRecord').init();
  });

  afterEach(async () => {
    await crowi.model('SearchQueryRecord').deleteMany({});
    await configure(false, 90);
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, snapshot);
  });

  describe('recordSearch', () => {
    it('stores only the R-2 fields, with the query capped and normalized', async () => {
      await configure(true, 30);
      const extra = { userId: 'u1', ip: '127.0.0.1', results: ['page'] };
      await recordSearch(crowi, { ...input({ query: '  Ｆｏｏ   Bar  ', resultCount: 3, source: 'cli' }), ...extra });

      const [row] = await rows();
      expect(Object.keys(row).sort()).toEqual(['_id', 'createdAt', 'expiresAt', 'normalized', 'query', 'resultCount', 'source']);
      expect(row).toMatchObject({ query: 'Ｆｏｏ   Bar', normalized: 'foo bar', resultCount: 3, source: 'cli' });
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(30 * DAY_MS);
    });

    it.each<[string, Partial<RecordSearchInput>]>([
      ['preview', { preview: true }],
      ['a later page', { page: 2 }],
      ['a tree filter', { tree: '/team/' }],
      ['a type filter', { type: 'user' }],
      ['a blank query', { query: '   ' }],
    ])('writes nothing for %s', async (_label, overrides) => {
      await configure(true);
      await recordSearch(crowi, input(overrides));
      expect(await rows()).toHaveLength(0);
    });

    it('writes nothing while recording is off', async () => {
      await recordSearch(crowi, input());
      expect(await rows()).toHaveLength(0);
    });

    it('never rejects when the write fails', async () => {
      await configure(true);
      const spy = jest.spyOn(crowi.model('SearchQueryRecord'), 'insertOne').mockRejectedValueOnce(new Error('down'));
      await expect(recordSearch(crowi, input())).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });
  });

  describe('normalization and capping', () => {
    it('applies NFKC, trims, collapses whitespace and lowercases', () => {
      expect(normalizeSearchQuery(' 　ＡＢＣ\t\n  ｶﾀｶﾅ ')).toBe('abc カタカナ');
    });

    it('cuts at 200 code points without splitting a surrogate pair', () => {
      const capped = capSearchQuery(`  ${'a'.repeat(199)}😀tail`);
      expect(Array.from(capped)).toHaveLength(200);
      expect(capped.endsWith('😀')).toBe(true);
    });
  });

  describe('retention', () => {
    it('defaults to 90 days and clamps to 1..3650', () => {
      expect(resolveRetentionDays(undefined)).toBe(90);
      expect(resolveRetentionDays('abc')).toBe(90);
      expect(resolveRetentionDays(Number.NaN)).toBe(90);
      expect(resolveRetentionDays(0)).toBe(1);
      expect(resolveRetentionDays(99999)).toBe(3650);
      expect(resolveSearchRecordingSettings(crowi).retentionDays).toBe(90);
    });

    it('has a TTL index on expiresAt', async () => {
      const indexes = await crowi.model('SearchQueryRecord').collection.indexes();
      expect(indexes).toEqual(expect.arrayContaining([expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 })]));
    });

    it('hides rows older than the current retention period from reads and counts', async () => {
      await insertRow('old', 0, 40);
      await insertRow('new', 0, 1);
      await configure(false, 30);

      expect((await readSearchQueryGroups(crowi)).groups.map((g) => g.query)).toEqual(['new']);
      expect(await countSearchRecords(crowi)).toBe(1);
    });

    it('moves every expiry when the period is raised or lowered', async () => {
      // Younger than the shortest period below, so the TTL monitor cannot remove them mid-test.
      await insertRow('a', 0, 1);
      await insertRow('b', 0, 2);

      for (const days of [3650, 5]) {
        await rescheduleSearchRecordsExpiry(crowi, days);
        const rescheduled = await rows();
        expect(rescheduled).toHaveLength(2);
        for (const row of rescheduled) {
          expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(days * DAY_MS);
        }
      }
    });
  });

  describe('readSearchQueryGroups', () => {
    it('keeps only groups whose latest search found nothing, counting every search', async () => {
      await insertRow('recovered', 0, 3);
      await insertRow('recovered', 5, 2);
      await insertRow('still-missing', 4, 3);
      await insertRow('still-missing', 0, 1);

      const zero = await readSearchQueryGroups(crowi, { zeroResultOnly: true });
      const all = await readSearchQueryGroups(crowi);

      expect(zero.groups.map((g) => [g.query, g.count])).toEqual([['still-missing', 2]]);
      expect(all.groups.map((g) => [g.query, g.count])).toEqual([
        ['still-missing', 2],
        ['recovered', 2],
      ]);
      expect(zero.groups[0].lastAt).toEqual(all.groups[0].lastAt);
    });

    it('honours since and limit', async () => {
      await insertRow('a', 0, 5);
      await insertRow('b', 0, 2);
      await insertRow('c', 0, 1);

      const since = new Date(Date.now() - 3 * DAY_MS);
      expect((await readSearchQueryGroups(crowi, { since })).groups.map((g) => g.query)).toEqual(['c', 'b']);
      expect(await readSearchQueryGroups(crowi, { limit: 2 })).toMatchObject({ truncated: true, groups: [{ query: 'c' }, { query: 'b' }] });
    });

    it('deleteSearchRecords removes every row and reports the number', async () => {
      await insertRow('a', 0, 1);
      await insertRow('b', 0, 1);
      expect(await deleteSearchRecords(crowi)).toBe(2);
      expect(await rows()).toHaveLength(0);
    });
  });
});

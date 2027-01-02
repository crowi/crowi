import { captureReadBarrier } from 'src/test/authorization-fixtures';
import {
  describeMemberListRepositoryContract,
  type MemberListContractHarness,
  memberListLegacyFixture,
  memberListUnicodeFixture,
} from 'src/test/member-list-repository-contract';
import { seedMemberListFixture } from 'src/test/member-list-seed';
import { crowi } from 'src/test/setup';

import type { MemberListRepository } from '../member-list-repository';
import { createMongooseMemberListRepository } from './member-list-repository';

const repositoryFor = (): MemberListRepository => createMongooseMemberListRepository(crowi.model('User'));

describeMemberListRepositoryContract('mongoose', async (fixture): Promise<MemberListContractHarness> => {
  const cleanup = await seedMemberListFixture(crowi.model('User'), fixture);
  return { repository: repositoryFor(), cleanup };
});

// Observed from the database: fullwidth/ASCII A tie on username, e/E tie on username, then the accent, then kana and kanji.
const UNICODE_ORDER: readonly number[] = [7, 8, 1, 2, 0, 3, 4, 5, 6];

describe('mongoose member list storage shapes', () => {
  const unicode = memberListUnicodeFixture();
  const legacy = memberListLegacyFixture();
  const cleanups: Array<() => Promise<void>> = [];
  let repository: MemberListRepository;
  const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
  const unicodeId = (index: number) => unicode.users[index].id;

  beforeAll(async () => {
    repository = repositoryFor();
    cleanups.push(await seedMemberListFixture(crowi.model('User'), unicode), await seedMemberListFixture(crowi.model('User'), legacy));
  });
  afterAll(async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  });

  it('matches Unicode names with the database regex semantics', async () => {
    const matches: Record<string, number[]> = {};
    for (const [index, user] of unicode.users.entries()) {
      const q = user.name as string;
      const page = await repository.searchActive({ q, limit: 50, offset: 0 });
      matches[q] = page.rows.map((row) => unicode.users.findIndex((candidate) => candidate.id === row.id)).sort((a, b) => a - b);
      expect(page.total).toBe(page.rows.length);
      expect(matches[q]).toContain(index);
    }
    // Only ASCII case folds; accents, kana and width never do.
    expect(matches).toEqual({
      'ML Unicode é': [0],
      'ML Unicode e': [1, 2],
      'ML Unicode E': [1, 2],
      'ML Unicode あ': [3],
      'ML Unicode ア': [4],
      'ML Unicode ｱ': [5],
      'ML Unicode 漢字': [6],
      'ML Unicode Ａ': [7],
      'ML Unicode A': [8],
    });
  });

  it('orders Unicode names by the database collation and concatenates pages', async () => {
    const full = await repository.searchActive({ q: 'ML Unicode', limit: 50, offset: 0 });
    expect(idsOf(full.rows)).toEqual(UNICODE_ORDER.map(unicodeId));
    const pages = [];
    for (let offset = 0; offset < full.total; offset += 2) pages.push(await repository.searchActive({ q: 'ML Unicode', limit: 2, offset }));
    expect(pages.flatMap((page) => idsOf(page.rows))).toEqual(UNICODE_ORDER.map(unicodeId));
  });

  it('preserves missing and null legacy values in plain rows', async () => {
    const find = async (q: string) => (await repository.searchActive({ q, limit: 10, offset: 0 })).rows;
    const [one] = await find('ML Legacy one');
    const [two] = await find('ML Legacy two');
    const [three] = await find('ml-legacy-three');
    const [four] = await find('ml-legacy-four');
    expect(one).toEqual({ id: legacy.users[0].id, name: 'ML Legacy one', image: 'https://img.test/legacy.png' });
    expect(Object.hasOwn(one, 'username')).toBe(false);
    expect(two).toEqual({ id: legacy.users[1].id, username: null, name: 'ML Legacy two', image: null });
    expect(three).toEqual({ id: legacy.users[2].id, username: 'ml-legacy-three' });
    expect(Object.hasOwn(three, 'name')).toBe(false);
    expect(Object.hasOwn(three, 'image')).toBe(false);
    expect(four).toEqual({ id: legacy.users[3].id, username: 'ml-legacy-four', name: null });
    for (const row of [one, two, three, four]) {
      expect(Object.keys(row).every((key) => ['id', 'username', 'name', 'image'].includes(key))).toBe(true);
    }
  });

  it('uses one concurrent count and projected page query over the same filter', async () => {
    const barrier = captureReadBarrier((record) => record.model === 'User' && (record.op === 'countDocuments' || record.op === 'find'), 2);
    try {
      const pending = repository.searchActive({ q: ' ML Group ', limit: 3, offset: 2 });
      await barrier.entered;
      barrier.release();
      await pending;
    } finally {
      await barrier.restore();
    }
    const starts = barrier.events.filter((event) => event.phase === 'start' && event.record.model === 'User').map((event) => event.record);
    expect(starts.map((record) => record.op).sort()).toEqual(['countDocuments', 'find']);
    const count = starts.find((record) => record.op === 'countDocuments');
    const page = starts.find((record) => record.op === 'find');
    if (!count || !page) throw new Error('expected both queries');
    expect(count.filter).toEqual(page.filter);
    expect(page.filter).toMatchObject({ status: crowi.model('User').STATUS_ACTIVE });
    expect(JSON.stringify(page.filter.$or)).toContain('ML Group');
    expect(page.fields).toEqual({ username: 1, name: 1, image: 1 });
    expect(page.options).toMatchObject({ skip: 2, limit: 3, sort: { name: 1, username: 1 }, collation: { locale: 'en', strength: 2 } });
    expect(count.options).not.toHaveProperty('skip');
    expect(count.options).not.toHaveProperty('limit');
    expect(count.options).not.toHaveProperty('collation');
  });

  it('rejects when either read fails instead of answering a partial page', async () => {
    for (const op of ['countDocuments', 'find']) {
      const original = crowi.model('User').base.Query.prototype.exec;
      const spy = jest.spyOn(crowi.model('User').base.Query.prototype, 'exec').mockImplementation(function (this: { op: string }, ...args: unknown[]) {
        if (this.op === op) return Promise.reject(new Error(`${op} failed`));
        return (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      } as never);
      try {
        await expect(repository.searchActive({ limit: 5, offset: 0 })).rejects.toThrow(`${op} failed`);
      } finally {
        spy.mockRestore();
      }
    }
  });
});

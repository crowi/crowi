/**
 * One set of fixtures and expectations for the member list port (`MemberListRepository.searchActive`), run against
 * the in-memory fake in a unit project and against the real Mongoose adapter in an integration project. This file
 * imports no Crowi, Mongo driver or Hono code: every id is a lowercase 24-digit hex string, a harness converts them
 * to its storage representation and supplies the repository, the shared fixture says what it must answer.
 */
import type { MemberListRepository, MemberListRow } from 'src/repository/member-list-repository';

export type MemberListFixtureUser = MemberListRow &
  Readonly<{
    state: 'active' | 'registered' | 'suspended' | 'deleted' | 'invited' | 'missing';
    email: string;
    introduction?: string;
    admin?: boolean;
  }>;

export type MemberListFixture = Readonly<{
  users: readonly MemberListFixtureUser[];
}>;

export type MemberListContractHarness = Readonly<{
  repository: MemberListRepository;
  cleanup: () => Promise<void>;
}>;

export const memberListId = (n: number): string => `c8${n.toString(16).padStart(22, '0')}`;

const A = memberListId(1);
const B = memberListId(2);
const C = memberListId(3);
const D = memberListId(4);
const E = memberListId(5);
const F = memberListId(6);
const G = memberListId(7);
const H = memberListId(8);

/** Fixed by the real database's collation (`en`, strength 2) and the `name`, `username` sort, not by a JS comparison. */
export const MEMBER_LIST_ORDER: readonly string[] = [A, B, C, D, E, H, F, G];

const SPECIAL_NAME = 'ML Group Literal .*(x)\\z';

export function memberListFixture(): MemberListFixture {
  const active = (n: number, username: string, name: string, extra: Partial<MemberListFixtureUser> = {}): MemberListFixtureUser => ({
    id: memberListId(n),
    state: 'active',
    username,
    name,
    email: `${username}@member-list.test`,
    ...extra,
  });
  const inactive = (n: number, state: MemberListFixtureUser['state']): MemberListFixtureUser => ({
    id: memberListId(n),
    state,
    username: `ml-${state}`,
    name: 'ML Group Alpha',
    email: `ml-${state}@member-list.test`,
  });
  const users = [
    active(1, 'ml-a', 'ML Group Alpha', { image: 'https://img.test/a.png' }),
    active(2, 'ml-b', 'ml group Alpha', { image: null }),
    active(3, 'ml-needle', 'ML Group Beta'),
    active(4, 'ml-d', SPECIAL_NAME),
    active(5, 'ml-e', 'ML Group Literal ordinary'),
    active(6, 'ml-f', 'ML Group 日本語'),
    active(7, 'ml-g', 'ML Group 日本語の例'),
    active(8, 'ml-h', 'ML Group Other', { email: 'needle@member-list.test', introduction: 'needle', admin: true }),
    inactive(9, 'registered'),
    inactive(10, 'suspended'),
    inactive(11, 'deleted'),
    inactive(12, 'invited'),
    inactive(13, 'missing'),
  ];
  // Inserted newest id first so a storage that answers in insertion order cannot pass by accident.
  return { users: [...users].reverse() };
}

const UNICODE_NAMES: readonly string[] = [
  'ML Unicode é',
  'ML Unicode e',
  'ML Unicode E',
  'ML Unicode あ',
  'ML Unicode ア',
  'ML Unicode ｱ',
  'ML Unicode 漢字',
  'ML Unicode Ａ',
  'ML Unicode A',
];

export const MEMBER_LIST_UNICODE_BASE = 0x100;

export function memberListUnicodeFixture(): MemberListFixture {
  return {
    users: UNICODE_NAMES.map((name, i) => ({
      id: memberListId(MEMBER_LIST_UNICODE_BASE + i),
      state: 'active' as const,
      username: `ml-unicode-${i}`,
      name,
      email: `ml-unicode-${i}@member-list.test`,
    })),
  };
}

export const MEMBER_LIST_LEGACY_BASE = 0x200;

/** Rows stored without a username or name, or with an explicit null, which the model permits. */
export function memberListLegacyFixture(): MemberListFixture {
  const base = MEMBER_LIST_LEGACY_BASE;
  const email = (i: number) => `ml-legacy-${i}@member-list.test`;
  return {
    users: [
      { id: memberListId(base), state: 'active', name: 'ML Legacy one', email: email(0), image: 'https://img.test/legacy.png' },
      { id: memberListId(base + 1), state: 'active', username: null, name: 'ML Legacy two', email: email(1), image: null },
      { id: memberListId(base + 2), state: 'active', username: 'ml-legacy-three', email: email(2) },
      { id: memberListId(base + 3), state: 'active', username: 'ml-legacy-four', name: null, email: email(3) },
    ],
  };
}

const lower = (value: string | null | undefined) => (value ?? '').toLowerCase();

/** A fake that answers the shared fixture only: ASCII-case literal substring matching, in the fixture's known order. */
export function createInMemoryMemberListRepository(fixture: MemberListFixture): MemberListRepository {
  return {
    searchActive: async ({ q, limit, offset }) => {
      const needle = q === undefined ? undefined : lower(q);
      const matched = fixture.users
        .filter((user) => user.state === 'active')
        .filter((user) => needle === undefined || lower(user.username).includes(needle) || lower(user.name).includes(needle))
        .sort((a, b) => MEMBER_LIST_ORDER.indexOf(a.id) - MEMBER_LIST_ORDER.indexOf(b.id));
      const rows = matched.slice(offset, offset + limit).map(({ id, username, name, image }) => ({
        id,
        ...(username !== undefined ? { username } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(image !== undefined ? { image } : {}),
      }));
      return { rows, total: matched.length };
    },
  };
}

const publicRow = ({ id, username, name, image }: MemberListFixtureUser): MemberListRow => ({
  id,
  ...(username !== undefined ? { username } : {}),
  ...(name !== undefined ? { name } : {}),
  ...(image !== undefined ? { image } : {}),
});

export function describeMemberListRepositoryContract(name: string, makeHarness: (fixture: MemberListFixture) => Promise<MemberListContractHarness>): void {
  describe(`member list repository contract: ${name}`, () => {
    const fixture = memberListFixture();
    const byId = new Map(fixture.users.map((user) => [user.id, user]));
    const expectedRows = (ids: readonly string[]) => ids.map((id) => publicRow(byId.get(id) as MemberListFixtureUser));
    let harness: MemberListContractHarness;

    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(() => harness.cleanup());

    const search = (input: { q?: string; limit?: number; offset?: number }) => harness.repository.searchActive({ limit: 50, offset: 0, ...input });
    const idsOf = (page: { rows: readonly MemberListRow[] }) => page.rows.map((row) => row.id);

    it('filters literal username/name matches and active users', async () => {
      const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
        ['ML Group Alpha', [A, B]],
        ['NEEDLE', [C]],
        ['Group Beta', [C]],
        ['Group Alpha Beta', []],
        ['.', [D]],
        ['*', [D]],
        ['(', [D]],
        ['\\', [D]],
        ['.*(x)\\z', [D]],
        ['日本語', [F, G]],
      ];
      for (const [q, expected] of cases) {
        const page = await search({ q });
        expect({ q, ids: idsOf(page), total: page.total }).toEqual({ q, ids: expected, total: expected.length });
      }
    });

    it('lists every active member in order with a total that ignores the window', async () => {
      const all = await search({});
      expect(idsOf(all)).toEqual(MEMBER_LIST_ORDER);
      expect(all.total).toBe(MEMBER_LIST_ORDER.length);
      expect(all.rows).toEqual(expectedRows(MEMBER_LIST_ORDER));
      for (const row of all.rows) {
        expect(typeof row.id).toBe('string');
        expect(Object.keys(row).every((key) => ['id', 'username', 'name', 'image'].includes(key))).toBe(true);
      }
    });

    it('orders and counts filtered rows before pagination', async () => {
      const full = await search({ q: 'ML Group' });
      expect(idsOf(full)).toEqual(MEMBER_LIST_ORDER);
      const pages = [];
      for (let offset = 0; offset < full.total; offset += 2) pages.push(await search({ q: 'ML Group', limit: 2, offset }));
      expect(pages.flatMap(idsOf)).toEqual(MEMBER_LIST_ORDER);
      expect(pages.map((page) => page.total)).toEqual([8, 8, 8, 8]);
      expect(pages.map((page) => page.rows.length)).toEqual([2, 2, 2, 2]);

      const tail = await search({ q: 'ML Group', limit: 5, offset: 6 });
      expect(idsOf(tail)).toEqual(MEMBER_LIST_ORDER.slice(6));
      expect(tail.total).toBe(8);
      const beyond = await search({ q: 'ML Group', limit: 5, offset: 100 });
      expect(beyond.rows).toEqual([]);
      expect(beyond.total).toBe(8);
      const filtered = await search({ q: 'ML Group Alpha', limit: 1, offset: 1 });
      expect(idsOf(filtered)).toEqual([B]);
      expect(filtered.total).toBe(2);
      const none = await search({ q: 'no member has this name' });
      expect(none).toEqual({ rows: [], total: 0 });
    });
  });
}

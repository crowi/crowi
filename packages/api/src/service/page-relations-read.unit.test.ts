import type { ActivityRepository } from 'src/repository/activity-repository';
import type { LikeRepository } from 'src/repository/like-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
import type { WatcherRepository } from 'src/repository/watcher-repository';
import { authorizeRelatedPageRead, type PageReadAuthorizer, type PageReadResult } from 'src/service/page-read-authorizer';
import {
  createInMemoryActivityRepository,
  createInMemoryBookmarkRepository,
  createInMemoryLikeRepository,
  createInMemorySeenRepository,
  createInMemoryUserRepository,
  createInMemoryWatcherRepository,
  describeActivityRepositoryContract,
  describeBookmarkRepositoryContract,
  describeLikeRepositoryContract,
  describeSeenRepositoryContract,
  describeUserRepositoryContract,
  describeWatcherRepositoryContract,
} from 'src/test/page-relations-repository-contract';

import { createLikersService, createSeenUsersLister, createSeenUsersService, createWatchStatusService } from './page-relations-read';

const input = { pageId: 'a'.repeat(24), actorId: 'b'.repeat(24) };
const AUTHORIZED = 'c'.repeat(24);
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

const allowed = (): jest.Mock<ReturnType<PageReadAuthorizer>, Parameters<PageReadAuthorizer>> =>
  jest.fn(async () => ({ kind: 'allowed', pageId: AUTHORIZED }) as PageReadResult);

const refusals: ReadonlyArray<[string, PageReadAuthorizer]> = [
  ['hidden', async () => ({ kind: 'hidden' })],
  ['forbidden', async () => ({ kind: 'forbidden' })],
  [
    'a rejected authorization',
    async () => {
      throw new Error('boom');
    },
  ],
];

const profile = (id: string, extra: Partial<UserProfileRow> = {}): UserProfileRow => ({ id, username: `u-${id}`, name: `N ${id}`, image: null, ...extra });

describe('authorizeRelatedPageRead', () => {
  it.each(refusals)('answers hidden for %s', async (_label, authorizer) => {
    expect(await authorizeRelatedPageRead(authorizer, input)).toEqual({ kind: 'hidden' });
  });

  it('hands over only the authorized page id and calls the authorizer once without deniedRead', async () => {
    const authorizer = allowed();
    expect(await authorizeRelatedPageRead(authorizer, { ...input, deniedRead: 'forbidden' } as typeof input)).toEqual({ kind: 'allowed', pageId: AUTHORIZED });
    expect(authorizer).toHaveBeenCalledTimes(1);
    expect(authorizer).toHaveBeenCalledWith(input);
  });
});

describe('seen users service', () => {
  const build = (userIds: readonly string[], profiles: readonly UserProfileRow[] = []) => {
    const authorizer = allowed();
    const listUserIdsByPageId = jest.fn(async () => userIds);
    const findActiveByIds = jest.fn(async (_ids: readonly string[]) => profiles);
    const users: Pick<UserRepository, 'findActiveByIds'> = { findActiveByIds };
    const seen: Pick<SeenRepository, 'listUserIdsByPageId'> = { listUserIdsByPageId };
    return {
      authorizer,
      listUserIdsByPageId,
      findActiveByIds,
      getSeenUsers: createSeenUsersService({ authorizer, seen, listSeenUsers: createSeenUsersLister({ users }) }),
    };
  };

  it.each(refusals)('reads nothing after %s', async (_label, authorizer) => {
    const listUserIdsByPageId = jest.fn();
    const findActiveByIds = jest.fn();
    const result = await createSeenUsersService({
      authorizer,
      seen: { listUserIdsByPageId },
      listSeenUsers: createSeenUsersLister({ users: { findActiveByIds } }),
    })(input);
    expect(result).toEqual({ kind: 'hidden' });
    expect(listUserIdsByPageId).not.toHaveBeenCalled();
    expect(findActiveByIds).not.toHaveBeenCalled();
  });

  it('reads the authorized page, counts every seen row, and skips the user query when there are none', async () => {
    const empty = build([]);
    expect(await empty.getSeenUsers(input)).toEqual({ kind: 'ok', users: [], count: 0 });
    expect(empty.authorizer).toHaveBeenCalledTimes(1);
    expect(empty.listUserIdsByPageId).toHaveBeenCalledWith(AUTHORIZED);
    expect(empty.findActiveByIds).not.toHaveBeenCalled();
  });

  it('applies limit to the seen rows before the active filter, keeps the full count and the user query order', async () => {
    const shown = [profile('3'), profile('1')];
    const { getSeenUsers, findActiveByIds } = build(['1', '2', '3', '4'], shown);
    expect(await getSeenUsers({ ...input, limit: 3 })).toEqual({ kind: 'ok', users: shown, count: 4 });
    expect(findActiveByIds).toHaveBeenCalledTimes(1);
    expect(findActiveByIds).toHaveBeenCalledWith(['1', '2', '3']);
  });

  it('shares the listing with a caller that already holds authorized ids', async () => {
    const findActiveByIds = jest.fn(async () => [profile('1')]);
    const listSeenUsers = createSeenUsersLister({ users: { findActiveByIds } });
    expect(await listSeenUsers({ userIds: ['1', '2'] })).toEqual({ users: [profile('1')], count: 2 });
    expect(findActiveByIds).toHaveBeenCalledWith(['1', '2']);
  });
});

describe('watch status service', () => {
  it.each(refusals)('does not read the watcher after %s', async (_label, authorizer) => {
    const isWatching = jest.fn();
    expect(await createWatchStatusService({ authorizer, watchers: { isWatching } })(input)).toEqual({ kind: 'hidden' });
    expect(isWatching).not.toHaveBeenCalled();
  });

  it('asks once for the authorized page and the actor and returns the answer as it is', async () => {
    for (const watching of [true, false]) {
      const authorizer = allowed();
      const isWatching = jest.fn(async () => watching);
      const watchers: Pick<WatcherRepository, 'isWatching'> = { isWatching };
      expect(await createWatchStatusService({ authorizer, watchers })(input)).toEqual({ kind: 'ok', watching });
      expect(authorizer).toHaveBeenCalledTimes(1);
      expect(isWatching).toHaveBeenCalledTimes(1);
      expect(isWatching).toHaveBeenCalledWith({ pageId: AUTHORIZED, userId: input.actorId });
    }
  });
});

describe('likers service', () => {
  const build = (
    likes: Awaited<ReturnType<LikeRepository['listByPageId']>>,
    activities: Awaited<ReturnType<ActivityRepository['listPageLikeTimestamps']>>,
    profiles: readonly UserProfileRow[],
  ) => {
    const authorizer = allowed();
    const listByPageId = jest.fn(async () => likes);
    const listPageLikeTimestamps = jest.fn(async (_pageId: string, _ids: readonly string[]) => activities);
    const findActiveByIds = jest.fn(async (_ids: readonly string[]) => profiles);
    return {
      authorizer,
      listByPageId,
      listPageLikeTimestamps,
      findActiveByIds,
      getLikers: createLikersService({ authorizer, likes: { listByPageId }, activities: { listPageLikeTimestamps }, users: { findActiveByIds } }),
    };
  };

  it.each(refusals)('reads nothing after %s', async (_label, authorizer) => {
    const listByPageId = jest.fn();
    const listPageLikeTimestamps = jest.fn();
    const findActiveByIds = jest.fn();
    const result = await createLikersService({ authorizer, likes: { listByPageId }, activities: { listPageLikeTimestamps }, users: { findActiveByIds } })(
      input,
    );
    expect(result).toEqual({ kind: 'hidden' });
    expect([listByPageId, listPageLikeTimestamps, findActiveByIds].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('queries neither activities nor users when the page has no likes', async () => {
    const { getLikers, listByPageId, listPageLikeTimestamps, findActiveByIds } = build([], [], []);
    expect(await getLikers(input)).toEqual({ kind: 'ok', likers: [], totalCount: 0 });
    expect(listByPageId).toHaveBeenCalledWith(AUTHORIZED);
    expect(listPageLikeTimestamps).not.toHaveBeenCalled();
    expect(findActiveByIds).not.toHaveBeenCalled();
  });

  it('keeps a like row time as it is and does not ask activities when every row has one', async () => {
    const { getLikers, listPageLikeTimestamps } = build([{ userId: '1', createdAt: at(10) }], [], [profile('1')]);
    const result = await getLikers(input);
    expect(result).toMatchObject({ kind: 'ok', totalCount: 1, likers: [{ userId: '1', likedAt: at(10) }] });
    expect(listPageLikeTimestamps).not.toHaveBeenCalled();
  });

  it('asks activities once for the rows without a time, takes the newest, and leaves null when there is none', async () => {
    const { getLikers, listPageLikeTimestamps } = build(
      [
        { userId: '1', createdAt: at(10) },
        { userId: '2', createdAt: null },
        { userId: '3', createdAt: null },
        { userId: '4', createdAt: null },
      ],
      [
        { userId: '2', createdAt: at(200) },
        { userId: '2', createdAt: at(300) },
        { userId: '2', createdAt: at(250) },
        { userId: '3', createdAt: null },
      ],
      [profile('1'), profile('2'), profile('3'), profile('4')],
    );
    const result = await getLikers(input);
    expect(listPageLikeTimestamps).toHaveBeenCalledTimes(1);
    expect(listPageLikeTimestamps).toHaveBeenCalledWith(AUTHORIZED, ['2', '3', '4']);
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.likers.map((liker) => [liker.userId, liker.likedAt])).toEqual([
      ['2', at(300)],
      ['1', at(10)],
      ['3', null],
      ['4', null],
    ]);
  });

  it('orders newest first, rows without a time last, equal times by user id, then limits after the active filter', async () => {
    const likes = ['9', '8', '7', '6', '5'].map((userId) => ({ userId, createdAt: null }));
    const { getLikers, findActiveByIds } = build(
      likes,
      [
        { userId: '8', createdAt: at(5) },
        { userId: '7', createdAt: at(5) },
        { userId: '6', createdAt: at(9) },
      ],
      // User 5's row is not active, so the profile list lacks it; 9 has no time.
      [profile('9'), profile('8'), profile('7'), profile('6')],
    );
    const all = await getLikers(input);
    if (all.kind !== 'ok') throw new Error('expected ok');
    expect(all.likers.map((liker) => liker.userId)).toEqual(['6', '7', '8', '9']);
    expect(all.totalCount).toBe(5);
    expect(findActiveByIds).toHaveBeenCalledWith(['9', '8', '7', '6', '5']);

    const limited = await getLikers({ ...input, limit: 2 });
    if (limited.kind !== 'ok') throw new Error('expected ok');
    expect(limited.likers.map((liker) => liker.userId)).toEqual(['6', '7']);
    expect(limited.totalCount).toBe(5);
  });

  it('copies the profile fields the response needs', async () => {
    const { getLikers } = build([{ userId: '1', createdAt: at(1) }], [], [profile('1', { username: 'ann', name: 'Ann', image: 'a.png' })]);
    expect(await getLikers(input)).toEqual({
      kind: 'ok',
      totalCount: 1,
      likers: [{ userId: '1', username: 'ann', name: 'Ann', image: 'a.png', likedAt: at(1) }],
    });
  });

  it('propagates a failure after authorization', async () => {
    const failure = new Error('read failed');
    const getLikers = createLikersService({
      authorizer: allowed(),
      likes: {
        listByPageId: async () => {
          throw failure;
        },
      },
      activities: { listPageLikeTimestamps: jest.fn() },
      users: { findActiveByIds: jest.fn() },
    });
    await expect(getLikers(input)).rejects.toBe(failure);
  });
});

describeSeenRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemorySeenRepository(fixture), cleanup: async () => {} }));
describeLikeRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryLikeRepository(fixture), cleanup: async () => {} }));
describeWatcherRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryWatcherRepository(fixture), cleanup: async () => {} }));
describeUserRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryUserRepository(fixture), cleanup: async () => {} }));
describeActivityRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryActivityRepository(fixture), cleanup: async () => {} }));
describeBookmarkRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryBookmarkRepository(fixture), cleanup: async () => {} }));

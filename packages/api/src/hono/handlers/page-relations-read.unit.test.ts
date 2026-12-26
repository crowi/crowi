import type { UserProfileRow } from 'src/repository/user-repository';
import type { GetLikers, GetSeenUsers, GetWatchStatus } from 'src/service/page-relations-read';
import { toUserPublicResponse } from 'src/util/user-public-response';

import { handleLikers, handleSeenUsers, handleWatchStatus, toSeenUsersBody } from './page-relations-read';

const pageId = 'a'.repeat(24);
const actorId = 'b'.repeat(24);
const NOT_FOUND = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };
const INVALID = { error: { code: 'INVALID_PAGE_ID', message: 'Invalid page_id' } };

const profile = (id: string, extra: Partial<UserProfileRow> = {}): UserProfileRow => ({
  id,
  username: 'ann',
  name: 'Ann',
  email: 'ann@example.com',
  image: null,
  introduction: '',
  createdAt: new Date(Date.UTC(2026, 0, 1)),
  admin: false,
  status: 2,
  ...extra,
});

describe('page relation handlers', () => {
  it('answers 400 for an invalid page id without calling the service', async () => {
    const getSeenUsers = jest.fn();
    const getWatchStatus = jest.fn();
    const getLikers = jest.fn();
    for (const bad of ['', 'xyz', 'A'.repeat(24), 'a'.repeat(23)]) {
      expect(await handleSeenUsers({ pageId: bad, actorId }, getSeenUsers)).toEqual({ status: 400, body: INVALID });
      expect(await handleWatchStatus({ pageId: bad, actorId }, getWatchStatus)).toEqual({ status: 400, body: INVALID });
      expect(await handleLikers({ pageId: bad, actorId }, getLikers)).toEqual({ status: 400, body: INVALID });
    }
    expect([getSeenUsers, getWatchStatus, getLikers].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('answers the same 404 body when the service hides the page', async () => {
    const hidden = async () => ({ kind: 'hidden' as const });
    expect(await handleSeenUsers({ pageId, actorId }, hidden as GetSeenUsers)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await handleWatchStatus({ pageId, actorId }, hidden as GetWatchStatus)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await handleLikers({ pageId, actorId }, hidden as GetLikers)).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('lets a service failure through for the registration to handle', async () => {
    const failure = new Error('read failed');
    const failing = async () => {
      throw failure;
    };
    await expect(handleSeenUsers({ pageId, actorId }, failing)).rejects.toBe(failure);
    await expect(handleWatchStatus({ pageId, actorId }, failing)).rejects.toBe(failure);
    await expect(handleLikers({ pageId, actorId }, failing)).rejects.toBe(failure);
  });

  it('hands the input to the service unchanged', async () => {
    const getSeenUsers = jest.fn<ReturnType<GetSeenUsers>, Parameters<GetSeenUsers>>(async () => ({ kind: 'ok', users: [], count: 0 }));
    await handleSeenUsers({ pageId, actorId, limit: 3 }, getSeenUsers);
    expect(getSeenUsers).toHaveBeenCalledWith({ pageId, actorId, limit: 3 });
  });

  it('projects viewers: count from the listing, each user as a public user', async () => {
    const users = [profile('1'), profile('2', { status: 4, username: 'gone' })];
    const body = toSeenUsersBody({ users, count: 5 });
    expect(body).toEqual({ seenUsers: users.map(toUserPublicResponse), seenUsersCount: 5 });
    expect(body.seenUsers[1].username).toBe('');
    expect(await handleSeenUsers({ pageId, actorId }, async () => ({ kind: 'ok', users, count: 5 }))).toEqual({ status: 200, body });
  });

  it('projects the watch state', async () => {
    expect(await handleWatchStatus({ pageId, actorId }, async () => ({ kind: 'ok', watching: true }))).toEqual({ status: 200, body: { watching: true } });
  });

  it('projects likers with the display name falling back to the username, avatar null and an ISO time', async () => {
    const likedAt = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    const result = await handleLikers({ pageId, actorId }, async () => ({
      kind: 'ok',
      totalCount: 3,
      likers: [
        { userId: '1', username: 'ann', name: 'Ann', image: 'a.png', likedAt },
        { userId: '2', username: 'bob', name: null, image: undefined, likedAt: null },
        { userId: '3', username: null, name: undefined, likedAt: null },
      ],
    }));
    expect(result).toEqual({
      status: 200,
      body: {
        totalCount: 3,
        users: [
          { id: '1', username: 'ann', displayName: 'Ann', avatarUrl: 'a.png', likedAt: likedAt.toISOString() },
          { id: '2', username: 'bob', displayName: 'bob', avatarUrl: null, likedAt: null },
          { id: '3', username: '', displayName: '', avatarUrl: null, likedAt: null },
        ],
      },
    });
  });
});

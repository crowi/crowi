import type { PageMutationRow } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { SetPageLike } from 'src/service/page-like';
import type { MarkPageSeen } from 'src/service/page-seen-write';
import type { SetWatchStatus } from 'src/service/page-watch-write';

import { handlePageLike, handlePageSeenWrite, handleWatchStatusWrite } from './page-relations-write';

const PAGE = 'a'.repeat(24);
const ACTOR = 'b'.repeat(24);
const ROW = {
  id: PAGE,
  path: '/p',
  creator: null,
  lastUpdateUser: null,
  createdAt: new Date(Date.UTC(2026, 0, 1)),
  updatedAt: null,
} as PageMutationRow;

describe('page like handler', () => {
  const ok: SetPageLike = async () => ({ kind: 'ok', row: ROW, relations: { likerCount: 2, seenUsersCount: 1, isLiked: true } });

  it('refuses a malformed id with 400 before the service is called', async () => {
    const service = jest.fn(ok);
    expect(await handlePageLike({ pageId: 'not-an-id', actorId: ACTOR, liked: true }, service)).toMatchObject({ status: 400 });
    expect(await handlePageLike({ pageId: PAGE.toUpperCase(), actorId: ACTOR, liked: true }, service)).toMatchObject({ status: 400 });
    expect(service).not.toHaveBeenCalled();
  });

  it('answers a hidden page with the one 404', async () => {
    expect(await handlePageLike({ pageId: PAGE, actorId: ACTOR, liked: false }, async () => ({ kind: 'hidden' }))).toMatchObject({ status: 404 });
  });

  it('projects the page without Revision meta, the AST or caller access, with the relation values', async () => {
    const result = await handlePageLike({ pageId: PAGE, actorId: ACTOR, liked: true }, ok);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.page).toMatchObject({ _id: PAGE, path: '/p', likerCount: 2, seenUsersCount: 1, isLiked: true, createdAt: '2026-01-01T00:00:00.000Z' });
    expect(result.body.page).not.toHaveProperty('access');
    expect(result.body.page.revision).toBeUndefined();
  });

  it('lets a failure of the service propagate', async () => {
    await expect(
      handlePageLike({ pageId: PAGE, actorId: ACTOR, liked: true }, async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
  });
});

describe('page seen write handler', () => {
  const user = {
    id: ACTOR,
    username: 'ann',
    name: 'Ann',
    email: 'ann@example.com',
    image: null,
    introduction: '',
    admin: false,
    status: 2,
    createdAt: null,
  } as unknown as UserProfileRow;
  const ok: MarkPageSeen = async () => ({ kind: 'ok', users: [user], count: 3 });

  it('refuses a malformed or upper-case id with 400 before the service is called', async () => {
    const service = jest.fn(ok);
    expect(await handlePageSeenWrite({ pageId: 'not-an-id', actorId: ACTOR }, service)).toMatchObject({ status: 400 });
    expect(await handlePageSeenWrite({ pageId: PAGE.toUpperCase(), actorId: ACTOR }, service)).toMatchObject({ status: 400 });
    expect(service).not.toHaveBeenCalled();
  });

  it('answers a hidden page with the one 404', async () => {
    expect(await handlePageSeenWrite({ pageId: PAGE, actorId: ACTOR }, async () => ({ kind: 'hidden' }))).toMatchObject({ status: 404 });
  });

  it('passes the input as it is and projects the viewers as public users with the full count', async () => {
    const service = jest.fn(ok);
    const result = await handlePageSeenWrite({ pageId: PAGE, actorId: ACTOR }, service);
    expect(result).toMatchObject({ status: 200, body: { seenUsersCount: 3 } });
    if (result.status !== 200) return;
    expect(result.body.seenUsers).toHaveLength(1);
    expect(result.body.seenUsers[0]).toMatchObject({ _id: ACTOR, username: 'ann', name: 'Ann' });
    expect(service).toHaveBeenCalledWith({ pageId: PAGE, actorId: ACTOR });
  });

  it('lets a failure of the service propagate', async () => {
    await expect(
      handlePageSeenWrite({ pageId: PAGE, actorId: ACTOR }, async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
  });
});

describe('watch status write handler', () => {
  it('refuses a malformed id, answers hidden with 404 and ok with the stored choice', async () => {
    const service = jest.fn<ReturnType<SetWatchStatus>, Parameters<SetWatchStatus>>(async ({ watching }) => ({ kind: 'ok', watching }));
    expect(await handleWatchStatusWrite({ pageId: 'x', actorId: ACTOR, watching: true }, service)).toMatchObject({ status: 400 });
    expect(service).not.toHaveBeenCalled();
    expect(await handleWatchStatusWrite({ pageId: PAGE, actorId: ACTOR, watching: false }, async () => ({ kind: 'hidden' }))).toMatchObject({ status: 404 });
    expect(await handleWatchStatusWrite({ pageId: PAGE, actorId: ACTOR, watching: false }, service)).toEqual({ status: 200, body: { watching: false } });
    expect(service).toHaveBeenCalledWith({ pageId: PAGE, actorId: ACTOR, watching: false });
  });

  it('lets a failure of the service propagate', async () => {
    await expect(
      handleWatchStatusWrite({ pageId: PAGE, actorId: ACTOR, watching: true }, async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
  });
});

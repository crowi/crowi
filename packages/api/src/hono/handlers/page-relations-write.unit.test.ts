import type { PageMutationRow } from 'src/repository/page-repository';
import type { SetPageLike } from 'src/service/page-like';
import type { SetWatchStatus } from 'src/service/page-watch-write';

import { handlePageLike, handleWatchStatusWrite } from './page-relations-write';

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

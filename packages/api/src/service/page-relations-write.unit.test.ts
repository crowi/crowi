import type { ActivityReference } from 'src/repository/activity-repository';
import type { PageMutationRow } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { PageMutationReadScope, PageReadAuthorizer, PageReadResult } from 'src/service/page-read-authorizer';
import { createInMemoryPageRelationsWriteHarness, describePageRelationsWriteRepositoryContract } from 'src/test/page-relations-repository-contract';

import { createSeenUsersLister } from './page-relations-read';
import { createPageSeenWriteService, type PageSeenWriteDependencies } from './page-seen-write';
import { createPageLikeService, type PageLikeDependencies, type PageLikeResult } from './page-like';
import { createWatchStatusWriteService } from './page-watch-write';

const PAGE = 'a'.repeat(24);
const CANONICAL = 'c'.repeat(24);
const ACTOR = 'b'.repeat(24);
const SCOPE: Readonly<{ kind: 'allowed' }> & PageMutationReadScope = Object.freeze({ kind: 'allowed', pageId: CANONICAL, purpose: 'relation-write' });
const ROW = { id: CANONICAL, path: '/p', creator: null, lastUpdateUser: null, createdAt: null, updatedAt: null } as PageMutationRow;

describe('page like service', () => {
  type Calls = string[];
  const setup = (
    overrides: { [K in keyof PageLikeDependencies]?: Partial<PageLikeDependencies[K]> } & { authorize?: PageReadAuthorizer<PageMutationReadScope> } = {},
  ) => {
    const calls: Calls = [];
    const reference = (id: string): ActivityReference => Object.freeze({ id });
    const deps: PageLikeDependencies = {
      authorizer:
        overrides.authorize ?? (async (input) => (calls.push(`authorize ${input.pageId} ${input.actorId}`), SCOPE as PageReadResult<PageMutationReadScope>)),
      pages: {
        existsForRelationWrite: async (id) => (calls.push(`exists ${id}`), true),
        readMutationResponse: async (scope) => (calls.push(`read ${scope.pageId}`), ROW),
        ...overrides.pages,
      },
      likes: {
        add: async (...a) => (calls.push(`add ${a}`), { inserted: true, rowPresent: true }),
        remove: async (...a) => (calls.push(`remove ${a}`), { removed: true }),
        existsByPageAndUser: async (...a) => (calls.push(`stillLiked ${a}`), true),
        countByPageIds: async (ids) => (calls.push(`count ${ids}`), new Map([[CANONICAL, 3]])),
        findLikedPageIds: async (ids, actor) => (calls.push(`liked ${ids} ${actor}`), new Set([CANONICAL])),
        ...overrides.likes,
      },
      seen: { countByPageIds: async () => new Map([[CANONICAL, 2]]), ...overrides.seen },
      activities: {
        savePageLike: async (...a) => (calls.push(`save ${a}`), reference('saved')),
        findPageLikes: async (...a) => (calls.push(`find ${a}`), [reference('one'), reference('two')]),
        deletePageLikes: async (page, actor, found) => void calls.push(`delete ${page} ${actor} ${found.map((f) => f.id)}`),
        ...overrides.activities,
      },
      startLikeNotifications: overrides.startLikeNotifications ?? ((activity) => void calls.push(`start ${activity.id}`)),
      emitRemovedLikeActivity: overrides.emitRemovedLikeActivity ?? ((activity) => void calls.push(`emit ${activity.id}`)),
    };
    return { calls, service: createPageLikeService(deps) };
  };
  const ok = (result: PageLikeResult) => {
    if (result.kind !== 'ok') throw new Error('expected ok');
    return result;
  };

  it('likes in order: authorize, add, existence, re-confirm, save, start, then reads back the response and relations', async () => {
    const { calls, service } = setup();
    const result = ok(await service({ pageId: PAGE, actorId: ACTOR, liked: true }));
    expect(calls.slice(0, 6)).toEqual([
      `authorize ${PAGE} ${ACTOR}`,
      `add ${CANONICAL},${ACTOR}`,
      `exists ${CANONICAL}`,
      `stillLiked ${CANONICAL},${ACTOR}`,
      `save ${CANONICAL},${ACTOR}`,
      'start saved',
    ]);
    expect(calls.indexOf(`read ${CANONICAL}`)).toBeGreaterThan(calls.indexOf('start saved'));
    expect(result.row).toBe(ROW);
    expect(result.relations).toEqual({ likerCount: 3, seenUsersCount: 2, isLiked: true });
  });

  it.each([
    ['hidden', async () => ({ kind: 'hidden' }) as const],
    ['forbidden', async () => ({ kind: 'forbidden' }) as const],
    [
      'a failed authorization',
      async (): Promise<never> => {
        throw new Error('boom');
      },
    ],
  ])('answers hidden for %s without writing anything', async (_name, authorize) => {
    const { calls, service } = setup({ authorize });
    expect(await service({ pageId: PAGE, actorId: ACTOR, liked: true })).toEqual({ kind: 'hidden' });
    expect(calls).toEqual([]);
  });

  it('starts nothing for a like that was already there, and does not re-confirm it', async () => {
    const { calls, service } = setup({ likes: { add: async () => ({ inserted: false, rowPresent: true }) } });
    ok(await service({ pageId: PAGE, actorId: ACTOR, liked: true }));
    expect(calls.some((call) => call.startsWith('save') || call.startsWith('start') || call.startsWith('stillLiked'))).toBe(false);
  });

  it('starts nothing when the like was removed before the re-confirmation, but still answers', async () => {
    const { calls, service } = setup({ likes: { existsByPageAndUser: async () => false } });
    ok(await service({ pageId: PAGE, actorId: ACTOR, liked: true }));
    expect(calls.some((call) => call.startsWith('save'))).toBe(false);
  });

  it.each([
    ['a row it inserted', { inserted: true, rowPresent: true }, true],
    ['a row that was already there', { inserted: false, rowPresent: true }, true],
    ['no row at all', { inserted: false, rowPresent: false }, false],
  ])('after the page was deleted: %s is %s taken back, then the request fails with no Activity', async (_name, outcome, compensates) => {
    const { calls, service } = setup({ likes: { add: async () => outcome }, pages: { existsForRelationWrite: async () => false } });
    await expect(service({ pageId: PAGE, actorId: ACTOR, liked: true })).rejects.toThrow('deleted during like');
    expect(calls.includes(`remove ${CANONICAL},${ACTOR}`)).toBe(compensates);
    expect(calls.some((call) => call.startsWith('save') || call.startsWith('read'))).toBe(false);
  });

  it('propagates a failing compensation', async () => {
    const { service } = setup({
      pages: { existsForRelationWrite: async () => false },
      likes: {
        remove: async () => {
          throw new Error('compensation failed');
        },
      },
    });
    await expect(service({ pageId: PAGE, actorId: ACTOR, liked: true })).rejects.toThrow('compensation failed');
  });

  it('unlikes in order: remove, existence, find, every emit, then delete with the same references, then reads back', async () => {
    const { calls, service } = setup();
    ok(await service({ pageId: PAGE, actorId: ACTOR, liked: false }));
    expect(calls.slice(0, 7)).toEqual([
      `authorize ${PAGE} ${ACTOR}`,
      `remove ${CANONICAL},${ACTOR}`,
      `exists ${CANONICAL}`,
      `find ${CANONICAL},${ACTOR}`,
      'emit one',
      'emit two',
      `delete ${CANONICAL} ${ACTOR} one,two`,
    ]);
    expect(calls.indexOf(`read ${CANONICAL}`)).toBeGreaterThan(6);
  });

  it('an unlike that removed nothing, or found nothing, emits and deletes nothing', async () => {
    const none = setup({ likes: { remove: async () => ({ removed: false }) } });
    ok(await none.service({ pageId: PAGE, actorId: ACTOR, liked: false }));
    expect(none.calls.some((call) => call.startsWith('find'))).toBe(false);

    const empty = setup({ activities: { findPageLikes: async () => [] } });
    ok(await empty.service({ pageId: PAGE, actorId: ACTOR, liked: false }));
    expect(empty.calls.some((call) => call.startsWith('emit') || call.startsWith('delete'))).toBe(false);
  });

  it('an unlike of a deleted page fails without compensation or Activity work', async () => {
    const { calls, service } = setup({ pages: { existsForRelationWrite: async () => false } });
    await expect(service({ pageId: PAGE, actorId: ACTOR, liked: false })).rejects.toThrow('deleted during unlike');
    expect(calls.some((call) => call.startsWith('add') || call.startsWith('find'))).toBe(false);
    expect(calls.filter((call) => call.startsWith('remove'))).toHaveLength(1);
  });

  it('keeps going after a failing Activity save or removal, without rolling the like back', async () => {
    const save = setup({
      activities: {
        savePageLike: async () => {
          throw new Error('save failed');
        },
      },
    });
    expect(ok(await save.service({ pageId: PAGE, actorId: ACTOR, liked: true })).relations.isLiked).toBe(true);
    expect(save.calls.some((call) => call.startsWith('start') || call.startsWith('remove'))).toBe(false);

    const start = setup({
      startLikeNotifications: () => {
        throw new Error('start failed');
      },
    });
    ok(await start.service({ pageId: PAGE, actorId: ACTOR, liked: true }));

    const find = setup({
      activities: {
        findPageLikes: async () => {
          throw new Error('find failed');
        },
      },
    });
    ok(await find.service({ pageId: PAGE, actorId: ACTOR, liked: false }));
    expect(find.calls.some((call) => call.startsWith('emit') || call.startsWith('delete'))).toBe(false);

    // A throwing emit skips the delete of that series.
    const emit = setup({
      emitRemovedLikeActivity: () => {
        throw new Error('emit failed');
      },
    });
    ok(await emit.service({ pageId: PAGE, actorId: ACTOR, liked: false }));
    expect(emit.calls.some((call) => call.startsWith('delete'))).toBe(false);
  });

  it.each([true, false])('starts the response read and the three relation reads before either finishes (liked=%s)', async (liked) => {
    const started: string[] = [];
    let releasePage: (row: PageMutationRow) => void = () => undefined;
    const pageRead = new Promise<PageMutationRow>((resolve) => {
      releasePage = resolve;
    });
    const { calls, service } = setup({
      pages: { readMutationResponse: () => (started.push('page'), pageRead) },
      likes: {
        countByPageIds: async () => (started.push('likes'), new Map([[CANONICAL, 3]])),
        findLikedPageIds: async () => (started.push('liked'), new Set([CANONICAL])),
      },
      seen: { countByPageIds: async () => (started.push('seen'), new Map([[CANONICAL, 2]])) },
    });
    const pending = service({ pageId: PAGE, actorId: ACTOR, liked });
    await new Promise((resolve) => setImmediate(resolve));
    // The Activity side effects are done before any read starts; the page read is still open while the relation reads ran.
    expect(started).toEqual(['page', 'likes', 'seen', 'liked']);
    releasePage(ROW);
    const result = ok(await pending);
    expect(result.row).toBe(ROW);
    expect(result.relations).toEqual({ likerCount: 3, seenUsersCount: 2, isLiked: true });
    expect(calls.length).toBeGreaterThan(0);
  });

  it('propagates a failing response read even when the relation reads succeeded', async () => {
    const { service } = setup({ pages: { readMutationResponse: async () => Promise.reject(new Error('page down')) } });
    await expect(service({ pageId: PAGE, actorId: ACTOR, liked: true })).rejects.toThrow('page down');
  });

  it.each([
    ['the like write', { likes: { add: async () => Promise.reject(new Error('down')) } }],
    ['the existence check', { pages: { existsForRelationWrite: async () => Promise.reject(new Error('down')) } }],
    ['the response read', { pages: { readMutationResponse: async () => Promise.reject(new Error('down')) } }],
    ['the relation counts', { likes: { countByPageIds: async () => Promise.reject(new Error('down')) } }],
  ])('propagates a failure of %s', async (_name, overrides) => {
    const { service } = setup(overrides as never);
    await expect(service({ pageId: PAGE, actorId: ACTOR, liked: true })).rejects.toThrow('down');
  });
});

describe('page seen write service', () => {
  const USER = (id: string): UserProfileRow =>
    ({
      id,
      username: `u-${id}`,
      name: `n-${id}`,
      email: `${id}@example.test`,
      image: null,
      introduction: '',
      admin: false,
      createdAt: null,
    }) as unknown as UserProfileRow;
  const OTHER = 'd'.repeat(24);
  const MISSING = 'e'.repeat(24);

  const setup = (overrides: { [K in keyof PageSeenWriteDependencies]?: Partial<PageSeenWriteDependencies[K]> } & { authorize?: PageReadAuthorizer } = {}) => {
    const calls: string[] = [];
    const deps: PageSeenWriteDependencies = {
      authorizer: overrides.authorize ?? (async (input) => (calls.push(`authorize ${input.pageId} ${input.actorId}`), { kind: 'allowed', pageId: CANONICAL })),
      pages: { existsForRelationWrite: async (id) => (calls.push(`exists ${id}`), true), ...overrides.pages },
      seen: {
        add: async (...a) => (calls.push(`add ${a}`), { inserted: true, rowPresent: true }),
        removeByPageId: async (id) => void calls.push(`remove ${id}`),
        listUserIdsAfterWrite: async (id) => (calls.push(`list ${id}`), [ACTOR, OTHER, MISSING]),
        ...overrides.seen,
      },
      listSeenUsers:
        overrides.listSeenUsers ??
        createSeenUsersLister({ users: { findActiveByIds: async (ids) => (calls.push(`users ${ids}`), [USER(ACTOR), USER(OTHER)]) } }),
    };
    return { calls, service: createPageSeenWriteService(deps) };
  };

  it('authorizes once, writes, confirms the page, reads every viewer back and counts all rows', async () => {
    const { calls, service } = setup();
    const result = await service({ pageId: PAGE, actorId: ACTOR });
    expect(calls).toEqual([
      `authorize ${PAGE} ${ACTOR}`,
      `add ${CANONICAL},${ACTOR}`,
      `exists ${CANONICAL}`,
      `list ${CANONICAL}`,
      `users ${[ACTOR, OTHER, MISSING]}`,
    ]);
    expect(result).toMatchObject({ kind: 'ok', count: 3 });
    expect(result.kind === 'ok' && result.users.map((user) => user.id)).toEqual([ACTOR, OTHER]);
  });

  it('skips the user lookup when nobody is listed', async () => {
    const { calls, service } = setup({ seen: { listUserIdsAfterWrite: async () => [] } });
    expect(await service({ pageId: PAGE, actorId: ACTOR })).toEqual({ kind: 'ok', users: [], count: 0 });
    expect(calls.some((call) => call.startsWith('users'))).toBe(false);
  });

  it.each([
    ['hidden', async () => ({ kind: 'hidden' }) as const],
    ['forbidden', async () => ({ kind: 'forbidden' }) as const],
    [
      'a failed authorization',
      async (): Promise<never> => {
        throw new Error('boom');
      },
    ],
  ])('answers hidden for %s and touches nothing', async (_name, authorize) => {
    const { calls, service } = setup({ authorize });
    expect(await service({ pageId: PAGE, actorId: ACTOR })).toEqual({ kind: 'hidden' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['a row it inserted', { inserted: true, rowPresent: true }, true],
    ['a row that was already there', { inserted: false, rowPresent: true }, true],
    ['no row at all', { inserted: false, rowPresent: false }, false],
  ])('after the page was deleted: %s is %s taken back, then the request fails without reading viewers', async (_name, outcome, compensates) => {
    const { calls, service } = setup({ seen: { add: async () => outcome }, pages: { existsForRelationWrite: async () => false } });
    await expect(service({ pageId: PAGE, actorId: ACTOR })).rejects.toThrow('deleted during seen');
    expect(calls.includes(`remove ${CANONICAL}`)).toBe(compensates);
    expect(calls.some((call) => call.startsWith('list') || call.startsWith('users'))).toBe(false);
  });

  it('reads the viewers back even when the upsert returned no row but the page exists', async () => {
    const { calls, service } = setup({ seen: { add: async () => ({ inserted: false, rowPresent: false }) } });
    expect(await service({ pageId: PAGE, actorId: ACTOR })).toMatchObject({ kind: 'ok' });
    expect(calls).toContain(`list ${CANONICAL}`);
  });

  it('propagates a failing compensation', async () => {
    const { service } = setup({
      pages: { existsForRelationWrite: async () => false },
      seen: {
        removeByPageId: async () => {
          throw new Error('compensation failed');
        },
      },
    });
    await expect(service({ pageId: PAGE, actorId: ACTOR })).rejects.toThrow('compensation failed');
  });

  it.each([
    ['the write', { seen: { add: async () => Promise.reject(new Error('down')) } }, ['exists', 'list', 'users']],
    ['the existence check', { pages: { existsForRelationWrite: async () => Promise.reject(new Error('down')) } }, ['remove', 'list', 'users']],
    ['the viewer read', { seen: { listUserIdsAfterWrite: async () => Promise.reject(new Error('down')) } }, ['remove', 'users']],
    ['the user lookup', { listSeenUsers: async () => Promise.reject(new Error('down')) }, ['remove']],
  ])('propagates a failure of %s without running later steps or taking the row back', async (_name, overrides, notCalled) => {
    const { calls, service } = setup(overrides as never);
    await expect(service({ pageId: PAGE, actorId: ACTOR })).rejects.toThrow('down');
    for (const prefix of notCalled) expect(calls.some((call) => call.startsWith(prefix))).toBe(false);
  });
});

describe('watch status write service', () => {
  const make = (authorizer: PageReadAuthorizer, setWatching = jest.fn(async () => undefined)) => ({
    setWatching,
    service: createWatchStatusWriteService({ authorizer, watchers: { setWatching } }),
  });
  const allowedAuthorizer: PageReadAuthorizer = async () => ({ kind: 'allowed', pageId: CANONICAL });

  it.each([true, false])('stores the choice (watching=%s) for the authorized page and the actor, and answers it', async (watching) => {
    const { setWatching, service } = make(allowedAuthorizer);
    expect(await service({ pageId: PAGE, actorId: ACTOR, watching })).toEqual({ kind: 'ok', watching });
    expect(setWatching).toHaveBeenCalledWith({ pageId: CANONICAL, userId: ACTOR, watching });
  });

  it.each([
    ['hidden', async () => ({ kind: 'hidden' }) as const],
    ['forbidden', async () => ({ kind: 'forbidden' }) as const],
    [
      'a failed authorization',
      async (): Promise<never> => {
        throw new Error('boom');
      },
    ],
  ])('stores nothing for %s', async (_name, authorizer) => {
    const { setWatching, service } = make(authorizer);
    expect(await service({ pageId: PAGE, actorId: ACTOR, watching: true })).toEqual({ kind: 'hidden' });
    expect(setWatching).not.toHaveBeenCalled();
  });

  it('propagates a failed store', async () => {
    const { service } = make(
      allowedAuthorizer,
      jest.fn(async () => Promise.reject(new Error('store down'))),
    );
    await expect(service({ pageId: PAGE, actorId: ACTOR, watching: true })).rejects.toThrow('store down');
  });
});

describePageRelationsWriteRepositoryContract('in-memory', () => createInMemoryPageRelationsWriteHarness());

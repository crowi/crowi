import type { ActivityReference } from 'src/repository/activity-repository';
import type { CommentWriteReference, PageCommentRow } from 'src/repository/comment-repository';
import type { CommentPageSnapshot } from 'src/repository/page-repository';
import type { AuthorizePageComment } from 'src/service/page-comment-authorizer';
import { createInMemoryCommentPostRepository, describeCommentPostRepositoryContract, pageRelationsFixture } from 'src/test/page-relations-repository-contract';

import { type AddPageCommentDependencies, createPageCommentWriteService, startCommentPostEffects } from './page-comment-write';

describeCommentPostRepositoryContract('in-memory', async (fixture) => createInMemoryCommentPostRepository(fixture));

const PAGE = 'a'.repeat(24);
const REVISION = 'b'.repeat(24);
const ACTOR = 'c'.repeat(24);
const INPUT = { pageId: PAGE, revisionId: REVISION, actorId: ACTOR, comment: 'hello', commentPosition: -1 };
const SNAPSHOT: CommentPageSnapshot = { status: 'published', path: '/p' };
const REFERENCE: CommentWriteReference = Object.freeze({ id: 'd'.repeat(24) });
const ROW: PageCommentRow = { id: REFERENCE.id, pageId: PAGE, revisionId: REVISION, creator: { kind: 'none' }, comment: 'hello' };

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const setup = (
  overrides: Partial<{ [K in keyof AddPageCommentDependencies]: Partial<AddPageCommentDependencies[K]> | AddPageCommentDependencies[K] }> = {},
) => {
  const calls: string[] = [];
  const jobs: Array<() => Promise<void>> = [];
  const authorizer: AuthorizePageComment =
    (overrides.authorizer as AuthorizePageComment | undefined) ??
    (async (input) => (
      calls.push(`authorize ${input.pageId} ${input.revisionId} ${input.actorId}`), { kind: 'allowed', pageId: PAGE, revisionId: REVISION, snapshot: SNAPSHOT }
    ));
  const deps: AddPageCommentDependencies = {
    authorizer,
    pages: { readCommentPostSnapshot: async (id) => (calls.push(`snapshot ${id}`), SNAPSHOT), ...overrides.pages },
    comments: {
      insertForPost: async (input) => (calls.push(`insert ${input.pageId} ${input.comment} ${input.commentPosition}`), REFERENCE),
      discardPost: async (reference) => void calls.push(`discard ${reference.id}`),
      populatePostCreator: async () => void calls.push('populate'),
      readPostRow: () => (calls.push('row'), ROW),
      ...overrides.comments,
    },
    activities: { savePageComment: async (...a) => (calls.push(`saveActivity ${a}`), Object.freeze({ id: 'e'.repeat(24) })), ...overrides.activities },
    effects: {
      startCommentCount: () => void calls.push('count'),
      trackCommentActivity: (job) => {
        calls.push('track');
        jobs.push(job);
      },
      startWatcherFanOut: (activity: ActivityReference) => void calls.push(`fanOut ${activity.id}`),
      emitCommentAdded: () => void calls.push('add'),
      ...overrides.effects,
    },
    autoWatch: (overrides.autoWatch as AddPageCommentDependencies['autoWatch'] | undefined) ?? (async () => (calls.push('watch'), { newlyWatching: true })),
  };
  return { calls, jobs, service: createPageCommentWriteService(deps) };
};

describe('page comment write service', () => {
  it('runs authorize, insert, check, count, track, add, populate, watch, row in that order and answers the row', async () => {
    const { calls, service } = setup();
    const result = await service(INPUT);
    expect(result).toEqual({ kind: 'ok', row: ROW, newlyWatching: true });
    expect(calls).toEqual([
      `authorize ${PAGE} ${REVISION} ${ACTOR}`,
      `insert ${PAGE} hello -1`,
      `snapshot ${PAGE}`,
      'count',
      'track',
      'add',
      'populate',
      'watch',
      'row',
    ]);
  });

  it('answers hidden without writing anything when the authorizer refuses', async () => {
    const { calls, service } = setup({ authorizer: async () => ({ kind: 'hidden' }) });
    expect(await service(INPUT)).toEqual({ kind: 'hidden' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['the page is gone', null],
    ['the status differs', { status: 'deleted', path: '/p' }],
    ['the path differs', { status: 'published', path: '/q' }],
  ])('takes back only the inserted row and starts no effect when %s', async (_name, current) => {
    const { calls, service } = setup({ pages: { readCommentPostSnapshot: async () => current } });
    expect(await service(INPUT)).toEqual({ kind: 'hidden' });
    expect(calls.slice(1)).toEqual([`insert ${PAGE} hello -1`, `discard ${REFERENCE.id}`]);
  });

  it('treats a missing status and a null status as the same state', async () => {
    const { service } = setup({
      authorizer: async () => ({ kind: 'allowed', pageId: PAGE, revisionId: REVISION, snapshot: { status: null, path: '/p' } }),
      pages: { readCommentPostSnapshot: async () => ({ status: null, path: '/p' }) },
    });
    expect((await service(INPUT)).kind).toBe('ok');
  });

  it('proceeds when the status and path are back to what was authorized', async () => {
    const { service } = setup({ pages: { readCommentPostSnapshot: async () => ({ ...SNAPSHOT }) } });
    expect((await service(INPUT)).kind).toBe('ok');
  });

  it('propagates a failed insert, snapshot read or discard and starts no effect', async () => {
    for (const [name, overrides] of [
      ['insert', { comments: { insertForPost: async () => Promise.reject(new Error('insert failed')) } }],
      ['snapshot', { pages: { readCommentPostSnapshot: async () => Promise.reject(new Error('snapshot failed')) } }],
      ['discard', { pages: { readCommentPostSnapshot: async () => null }, comments: { discardPost: async () => Promise.reject(new Error('discard failed')) } }],
    ] as const) {
      const { calls, service } = setup(overrides);
      await expect(service(INPUT)).rejects.toThrow(`${name} failed`);
      expect(calls).not.toContain('count');
      expect(calls).not.toContain('add');
    }
  });

  it('does not wait for the Activity job or the notifications before answering', async () => {
    const saved = deferred<ActivityReference>();
    const { calls, jobs, service } = setup({ activities: { savePageComment: () => saved.promise } });
    expect((await service(INPUT)).kind).toBe('ok');
    const done = jobs[0]();
    expect(calls).not.toContain('fanOut x');
    saved.resolve(Object.freeze({ id: 'x' }));
    await done;
    expect(calls).toContain('fanOut x');
  });

  it('starts no fan-out when the Activity was not saved', async () => {
    const { calls, jobs, service } = setup({ activities: { savePageComment: async () => Promise.reject(new Error('activity failed')) } });
    await service(INPUT);
    await expect(jobs[0]()).rejects.toThrow('activity failed');
    expect(calls.some((call) => call.startsWith('fanOut'))).toBe(false);
  });

  it('does not auto-watch after a failed populate, and propagates it', async () => {
    const { calls, service } = setup({ comments: { populatePostCreator: async () => Promise.reject(new Error('populate failed')) } });
    await expect(service(INPUT)).rejects.toThrow('populate failed');
    expect(calls).toContain('count');
    expect(calls).not.toContain('watch');
    expect(calls).not.toContain('row');
  });

  it('answers with newlyWatching false after an auto-watch Error, and still reads the row', async () => {
    const { calls, service } = setup({ autoWatch: async () => Promise.reject(new Error('watch failed')) });
    expect(await service(INPUT)).toEqual({ kind: 'ok', row: ROW, newlyWatching: false });
    expect(calls.at(-1)).toBe('row');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('propagates the TypeError of reading the message of a %s rejection, after the effects started and before the row is read', async (_name, reason) => {
    const { calls, service } = setup({ autoWatch: () => Promise.reject(reason) });
    await expect(service(INPUT)).rejects.toThrow(TypeError);
    expect(calls).toEqual(expect.arrayContaining(['count', 'track', 'add', 'populate']));
    expect(calls).not.toContain('row');
  });

  it('propagates a failure of the row conversion after the watch', async () => {
    const { calls, service } = setup({
      comments: {
        readPostRow: () => {
          throw new Error('row failed');
        },
      },
    });
    await expect(service(INPUT)).rejects.toThrow('row failed');
    expect(calls).toContain('watch');
  });

  it('propagates an add listener that throws synchronously', async () => {
    const { service } = setup({
      effects: {
        emitCommentAdded: () => {
          throw new Error('listener failed');
        },
      },
    });
    await expect(service(INPUT)).rejects.toThrow('listener failed');
  });
});

describe('startCommentPostEffects', () => {
  const run = (wasNew: boolean) => {
    const calls: string[] = [];
    const jobs: Array<() => Promise<void>> = [];
    startCommentPostEffects(
      REFERENCE,
      wasNew,
      {
        startCommentCount: () => void calls.push('count'),
        trackCommentActivity: (job) => {
          calls.push('track');
          jobs.push(job);
        },
        startWatcherFanOut: () => void calls.push('fanOut'),
        emitCommentAdded: () => void calls.push('add'),
      },
      async () => Object.freeze({ id: 'z' }),
    );
    return { calls, jobs };
  };

  it('starts count, the Activity job and then add for a new comment', async () => {
    const { calls, jobs } = run(true);
    expect(calls).toEqual(['count', 'track', 'add']);
    await jobs[0]();
    expect(calls.at(-1)).toBe('fanOut');
  });

  it('leaves add out for a comment saved again', () => {
    expect(run(false).calls).toEqual(['count', 'track']);
  });

  it('uses a fixture independent of the shared one', () => {
    expect(pageRelationsFixture().pages.comment).toMatch(/^[0-9a-f]{24}$/);
  });
});

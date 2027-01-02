import type { RenderedAstValue } from '@crowi/api-contract';

import type { PageViewRow } from 'src/repository/page-repository';
import type { GetPageView, PageViewResult } from 'src/service/page-view';
import { toPageViewResponse, withRequiredRevisionForResponse } from 'src/util/page-view-response';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';

import { finishPageViewResponse, handlePageView, type PageViewHttpInput } from './page-view';

const actorId = 'e'.repeat(24);
const pageId = 'a'.repeat(24);
const revisionId = 'b'.repeat(24);
const credential: PageViewHttpInput['credential'] = { kind: 'web', scopes: new Set(['pages:read']) };
const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
const envelope: RenderedAstValue = { astVersion: 1, root: { type: 'root', children: [] } };

const row = (rest: Partial<PageViewRow> = {}): PageViewRow => ({
  id: pageId,
  path: '/doc',
  revision: {
    id: revisionId,
    path: '/doc',
    body: '# hi',
    author: null,
    createdAt: at,
    meta: { toc: [{ level: 1, text: 'hi', anchorId: 'hi' }] },
    renderedAst: { type: 'root' },
  },
  renderSource: null,
  createdAt: at,
  updatedAt: at,
  creator: null,
  lastUpdateUser: null,
  ...rest,
});
const ok = (rest: Partial<Extract<PageViewResult, { kind: 'ok' }>> = {}): PageViewResult => ({
  kind: 'ok',
  row: row(),
  relations: { likerCount: 2, seenUsersCount: 3, isLiked: true },
  access: null,
  artifacts: null,
  ...rest,
});
const pick = jest.fn<ReturnType<PickRenderedAstShape>, Parameters<PickRenderedAstShape>>(() => envelope);
const serviceOf = (result: PageViewResult) => jest.fn<ReturnType<GetPageView>, Parameters<GetPageView>>(async () => result);
const base = { actorId, credential };

describe('handlePageView target selection', () => {
  it('prefers the id over the path, at the requested version', async () => {
    const getPageView = serviceOf({ kind: 'hidden' });
    await handlePageView({ ...base, pageId, path: '/doc', revisionId }, getPageView, pick);
    expect(getPageView).toHaveBeenCalledWith({ target: { kind: 'id', pageId, revisionId }, actorId, credential });
  });

  it('reads a path with its version, or the current one when the version is empty or absent', async () => {
    const getPageView = serviceOf({ kind: 'hidden' });
    await handlePageView({ ...base, path: '/doc', revisionId }, getPageView, pick);
    await handlePageView({ ...base, path: '/doc', revisionId: '' }, getPageView, pick);
    await handlePageView({ ...base, path: '/doc' }, getPageView, pick);
    expect(getPageView.mock.calls.map(([input]) => input.target)).toEqual([
      { kind: 'path', path: '/doc', revisionId },
      { kind: 'path', path: '/doc', revisionId: null },
      { kind: 'path', path: '/doc', revisionId: null },
    ]);
  });

  it('treats an empty id as no id, and answers 404 without reading when neither names a page', async () => {
    const getPageView = serviceOf({ kind: 'hidden' });
    await handlePageView({ ...base, pageId: '', path: '/doc' }, getPageView, pick);
    expect(getPageView.mock.calls[0][0].target.kind).toBe('path');

    getPageView.mockClear();
    for (const input of [{}, { pageId: '', path: '' }]) {
      expect(await handlePageView({ ...base, ...input }, getPageView, pick)).toEqual({
        status: 404,
        body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
      });
    }
    expect(getPageView).not.toHaveBeenCalled();
  });
});

describe('handlePageView answers', () => {
  it('maps hidden to the 404 body and forbidden to the 403 body', async () => {
    expect(await handlePageView({ ...base, pageId }, serviceOf({ kind: 'hidden' }), pick)).toEqual({
      status: 404,
      body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
    });
    expect(await handlePageView({ ...base, pageId }, serviceOf({ kind: 'forbidden' }), pick)).toEqual({
      status: 403,
      body: { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' } },
    });
    expect(pick).not.toHaveBeenCalled();
  });

  it('answers 200 with the page, its id for the recent-views record, and the negotiated AST', async () => {
    pick.mockClear();
    const result = await handlePageView(
      { ...base, pageId, astVersion: 1 },
      serviceOf(ok({ artifacts: { meta: { toc: [] }, renderedAst: { type: 'root' }, renderedAstArtifactKey: 'k' } })),
      pick,
    );
    if (result.status !== 200) throw new Error('expected 200');
    expect(result.pageId).toBe(pageId);
    expect(pick).toHaveBeenCalledWith(1, { type: 'root' });
    expect(result.body.page).toMatchObject({
      _id: pageId,
      path: '/doc',
      likerCount: 2,
      seenUsersCount: 3,
      isLiked: true,
      access: null,
      revision: { _id: revisionId, body: '# hi', renderedAst: envelope, renderedAstArtifactKey: 'k' },
    });
  });

  it('keeps stored meta and AST when nothing was computed, and keeps the caller access value', async () => {
    const access = { authorityMode: 'model', accountLevel: 'edit', effectiveLevel: 'edit', operations: {} } as never;
    const result = await handlePageView({ ...base, pageId }, serviceOf(ok({ access })), pick);
    if (result.status !== 200) throw new Error('expected 200');
    expect(result.body.page.access).toBe(access);
    expect(result.body.page.revision).toMatchObject({ meta: { toc: [{ level: 1, text: 'hi', anchorId: 'hi' }] }, renderedAst: { type: 'root' } });
  });

  it('omits an artifact revision’s Markdown-derived fields and a missing revision', async () => {
    const artifact = toPageViewResponse(
      ok({
        row: row({
          revision: {
            id: revisionId,
            path: '/doc',
            body: '<p>x</p>',
            author: null,
            createdAt: at,
            contentType: 'artifact',
            meta: { toc: [] },
            renderedAst: {},
          },
        }),
      }) as Extract<PageViewResult, { kind: 'ok' }>,
      undefined,
      pick,
    );
    expect(JSON.parse(JSON.stringify(artifact.revision))).not.toHaveProperty('renderedAst');
    expect(JSON.parse(JSON.stringify(artifact.revision))).not.toHaveProperty('meta');

    const result = await handlePageView({ ...base, pageId }, serviceOf(ok({ row: row({ revision: null }) })), pick);
    if (result.status !== 200) throw new Error('expected 200');
    const page = withRequiredRevisionForResponse(result.body.page);
    expect(page).toBe(result.body.page);
    expect(JSON.parse(JSON.stringify(page))).not.toHaveProperty('revision');
    expect(page.access).toBeNull();
  });

  it('does not catch what the service or the picker throws', async () => {
    const failure = new Error('boom');
    await expect(
      handlePageView(
        { ...base, pageId },
        async () => {
          throw failure;
        },
        pick,
      ),
    ).rejects.toBe(failure);
    await expect(
      handlePageView({ ...base, pageId }, serviceOf(ok({ artifacts: { renderedAst: {} } })), () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

describe('finishPageViewResponse', () => {
  const log = jest.fn();
  beforeEach(() => log.mockClear());

  it('builds the response first, then records once without waiting for it', async () => {
    const order: string[] = [];
    const record = jest.fn(() => {
      order.push('record');
      return new Promise<void>(() => {});
    });
    const response = finishPageViewResponse(
      () => {
        order.push('response');
        return { ok: true };
      },
      record,
      actorId,
      pageId,
      log,
    );
    expect(response).toEqual({ ok: true });
    expect(order).toEqual(['response', 'record']);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(actorId, pageId);
  });

  it('does not record when the response could not be built', () => {
    const record = jest.fn(async () => {});
    const failure = new Error('serialize');
    expect(() =>
      finishPageViewResponse(
        () => {
          throw failure;
        },
        record,
        actorId,
        pageId,
        log,
      ),
    ).toThrow(failure);
    expect(record).not.toHaveBeenCalled();
  });

  it('logs a synchronous throw and a rejection and still returns the response', async () => {
    const thrown = new Error('sync');
    const rejected = new Error('async');
    expect(
      finishPageViewResponse(
        () => 'a',
        () => {
          throw thrown;
        },
        actorId,
        pageId,
        log,
      ),
    ).toBe('a');
    expect(
      finishPageViewResponse(
        () => 'b',
        async () => Promise.reject(rejected),
        actorId,
        pageId,
        log,
      ),
    ).toBe('b');
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.mock.calls.map(([error]) => error)).toEqual([thrown, rejected]);
  });
});

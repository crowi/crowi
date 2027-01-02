import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageViewReadEvidence, PageViewRow } from 'src/repository/page-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { PageReadAuthorizer, PageViewReadInput, PageViewReadScope, PageViewTarget, ReadPageViewCallerAccess } from 'src/service/page-read-authorizer';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';

import { computePageViewArtifacts, createPageViewService, type PageViewDependencies } from './page-view';

const actorId = 'e'.repeat(24);
const pageId = 'a'.repeat(24);
const credential: CallerAccessCredential = { kind: 'oauth', scopes: new Set(['pages:read']) };
const idTarget: PageViewTarget = { kind: 'id', pageId };
const access: PageCallerAccess = { authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read', operations: {} as PageCallerAccess['operations'] };

const revisionRow = { id: 'b'.repeat(24), path: '/p', body: '# hi', author: null, createdAt: null } as const;
const viewRow = (rest: Partial<PageViewRow> = {}): PageViewRow => ({
  id: pageId,
  path: '/p',
  revision: revisionRow,
  renderSource: { body: '# hi', meta: { toc: [] }, renderedAst: { type: 'root' }, rendererVersion: '1.0.0', contentType: 'markdown' },
  createdAt: null,
  updatedAt: null,
  creator: null,
  lastUpdateUser: null,
  ...rest,
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const build = (overrides: { auth?: 'allowed' | 'hidden' | 'forbidden'; row?: PageViewRow | null } = {}) => {
  const issued: PageViewReadScope[] = [];
  const authorizer = jest.fn<
    ReturnType<PageReadAuthorizer<PageViewReadScope, PageViewReadInput>>,
    Parameters<PageReadAuthorizer<PageViewReadScope, PageViewReadInput>>
  >(async () => {
    const kind = overrides.auth ?? 'allowed';
    if (kind !== 'allowed') return { kind };
    const scope = Object.freeze({ kind: 'allowed' as const, pageId });
    issued.push(scope);
    return scope;
  });
  const findView = jest.fn(async (_scope: PageViewReadEvidence) => (overrides.row === undefined ? viewRow() : overrides.row));
  const readCallerAccess = jest.fn<ReturnType<ReadPageViewCallerAccess>, Parameters<ReadPageViewCallerAccess>>(async () => access);
  const countByPageIds = jest.fn(async (_ids: readonly string[]): Promise<ReadonlyMap<string, number>> => new Map([[pageId, 3]]));
  const findLikedPageIds = jest.fn(async (_ids: readonly string[], _actor: string): Promise<ReadonlySet<string>> => new Set([pageId]));
  const seenCounts = jest.fn(async (_ids: readonly string[]): Promise<ReadonlyMap<string, number>> => new Map([[pageId, 5]]));
  const computeRenderArtifacts = jest.fn<ReturnType<ComputeRevisionRenderArtifacts>, Parameters<ComputeRevisionRenderArtifacts>>(async () => ({
    meta: { toc: [] },
    renderedAst: { type: 'root', children: [] },
    renderedAstArtifactKey: 'key',
  }));
  const deps: PageViewDependencies = {
    authorizer,
    pages: { findView },
    readCallerAccess,
    likes: { countByPageIds, findLikedPageIds },
    seen: { countByPageIds: seenCounts },
    computeRenderArtifacts,
  };
  return {
    getPageView: createPageViewService(deps),
    authorizer,
    findView,
    readCallerAccess,
    countByPageIds,
    findLikedPageIds,
    seenCounts,
    computeRenderArtifacts,
    issued,
  };
};

describe('page view service', () => {
  it('reads the row, access and relations under the one scope the authorizer issued', async () => {
    const t = build();
    const result = await t.getPageView({ target: idTarget, actorId, credential });
    if (result.kind !== 'ok') throw new Error('expected ok');

    expect(t.authorizer).toHaveBeenCalledWith({ target: idTarget, actorId, deniedRead: 'forbidden' });
    expect(t.findView).toHaveBeenCalledTimes(1);
    expect(t.findView.mock.calls[0][0]).toBe(t.issued[0]);
    expect(t.readCallerAccess).toHaveBeenCalledTimes(1);
    expect(t.readCallerAccess.mock.calls[0][0]).toBe(t.issued[0]);
    expect(t.readCallerAccess.mock.calls[0][1]).toBe(credential);
    expect(result.access).toBe(access);
    expect(result.relations).toEqual({ likerCount: 3, seenUsersCount: 5, isLiked: true });
    expect(t.countByPageIds).toHaveBeenCalledWith([pageId]);
    expect(t.findLikedPageIds).toHaveBeenCalledWith([pageId], actorId);
  });

  it('answers hidden and forbidden before reading anything else', async () => {
    for (const auth of ['hidden', 'forbidden'] as const) {
      const t = build({ auth });
      expect(await t.getPageView({ target: idTarget, actorId, credential })).toEqual({ kind: auth });
      expect(t.findView).not.toHaveBeenCalled();
      expect(t.readCallerAccess).not.toHaveBeenCalled();
      expect(t.countByPageIds).not.toHaveBeenCalled();
      expect(t.computeRenderArtifacts).not.toHaveBeenCalled();
    }
  });

  it('is hidden when the version named cannot be read, without reading access, counts or rendering', async () => {
    const t = build({ row: null });
    expect(await t.getPageView({ target: { kind: 'path', path: '/p', revisionId: 'c'.repeat(24) }, actorId, credential })).toEqual({ kind: 'hidden' });
    expect(t.readCallerAccess).not.toHaveBeenCalled();
    expect(t.countByPageIds).not.toHaveBeenCalled();
    expect(t.computeRenderArtifacts).not.toHaveBeenCalled();
  });

  it('starts the access read and all three relation reads before any of them settles', async () => {
    const t = build();
    const gates = {
      access: deferred<PageCallerAccess | null>(),
      likes: deferred<ReadonlyMap<string, number>>(),
      seen: deferred<ReadonlyMap<string, number>>(),
      liked: deferred<ReadonlySet<string>>(),
    };
    t.readCallerAccess.mockImplementation(() => gates.access.promise);
    t.countByPageIds.mockImplementation(() => gates.likes.promise);
    t.seenCounts.mockImplementation(() => gates.seen.promise);
    t.findLikedPageIds.mockImplementation(() => gates.liked.promise);

    const pending = t.getPageView({ target: idTarget, actorId, credential });
    await new Promise((resolve) => setImmediate(resolve));
    expect([t.readCallerAccess, t.countByPageIds, t.seenCounts, t.findLikedPageIds].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1, 1]);
    expect(t.computeRenderArtifacts).not.toHaveBeenCalled();

    gates.access.resolve(null);
    gates.likes.resolve(new Map());
    gates.seen.resolve(new Map());
    gates.liked.resolve(new Set());
    const result = await pending;
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.access).toBeNull();
    expect(result.relations).toEqual({ likerCount: 0, seenUsersCount: 0, isLiked: false });
  });

  it('renders the selected markdown revision once, with the actor and the stored values', async () => {
    const t = build();
    const result = await t.getPageView({ target: idTarget, actorId, credential });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(t.computeRenderArtifacts).toHaveBeenCalledTimes(1);
    expect(t.computeRenderArtifacts).toHaveBeenCalledWith({
      storedMeta: { toc: [] },
      storedAst: { type: 'root' },
      body: '# hi',
      actor: { kind: 'user', userId: actorId },
      storedRendererVersion: '1.0.0',
      pageId,
    });
    expect(result.artifacts).toEqual({ meta: { toc: [] }, renderedAst: { type: 'root', children: [] }, renderedAstArtifactKey: 'key' });
  });

  it('renders an empty body, treats a missing content type as markdown, and does not render an artifact revision or a missing one', async () => {
    const empty = build({ row: viewRow({ renderSource: { body: '', contentType: undefined } }) });
    expect((await empty.getPageView({ target: idTarget, actorId, credential })).kind).toBe('ok');
    expect(empty.computeRenderArtifacts).toHaveBeenCalledWith(expect.objectContaining({ body: '' }));

    for (const row of [
      viewRow({ renderSource: { body: '<p>x</p>', contentType: 'artifact' } }),
      viewRow({ revision: null, renderSource: null }),
      viewRow({ renderSource: null }),
    ]) {
      const t = build({ row });
      const result = await t.getPageView({ target: idTarget, actorId, credential });
      if (result.kind !== 'ok') throw new Error('expected ok');
      expect(result.artifacts).toBeNull();
      expect(t.computeRenderArtifacts).not.toHaveBeenCalled();
    }
  });

  it('decides rendering from the revision, not from the page content type', async () => {
    const t = build({ row: viewRow({ contentType: 'artifact' }) });
    await t.getPageView({ target: idTarget, actorId, credential });
    expect(t.computeRenderArtifacts).toHaveBeenCalledTimes(1);
  });

  it('rejects when a dependency fails instead of answering', async () => {
    const failure = new Error('boom');
    for (const fail of ['authorizer', 'findView', 'readCallerAccess', 'countByPageIds', 'computeRenderArtifacts'] as const) {
      const t = build();
      t[fail].mockRejectedValueOnce(failure);
      await expect(t.getPageView({ target: idTarget, actorId, credential })).rejects.toBe(failure);
    }
  });
});

describe('computePageViewArtifacts', () => {
  const compute = () =>
    jest.fn<ReturnType<ComputeRevisionRenderArtifacts>, Parameters<ComputeRevisionRenderArtifacts>>(async () => ({
      meta: { toc: [] },
      renderedAst: { type: 'root', children: [] },
      renderedAstArtifactKey: 'key',
    }));

  it('renders the selected markdown revision once, with the actor and the stored values', async () => {
    const render = compute();
    expect(await computePageViewArtifacts(render, viewRow(), actorId)).toEqual({
      meta: { toc: [] },
      renderedAst: { type: 'root', children: [] },
      renderedAstArtifactKey: 'key',
    });
    expect(render).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith({
      storedMeta: { toc: [] },
      storedAst: { type: 'root' },
      body: '# hi',
      actor: { kind: 'user', userId: actorId },
      storedRendererVersion: '1.0.0',
      pageId,
    });
  });

  it('renders an empty body, treats a missing content type as markdown, and does not render an artifact revision or a missing one', async () => {
    const empty = compute();
    await computePageViewArtifacts(empty, viewRow({ renderSource: { body: '', contentType: undefined } }), actorId);
    expect(empty).toHaveBeenCalledWith(expect.objectContaining({ body: '' }));

    for (const row of [
      viewRow({ renderSource: { body: '<p>x</p>', contentType: 'artifact' } }),
      viewRow({ revision: null, renderSource: null }),
      viewRow({ renderSource: null }),
    ]) {
      const render = compute();
      expect(await computePageViewArtifacts(render, row, actorId)).toBeNull();
      expect(render).not.toHaveBeenCalled();
    }
  });

  it('decides rendering from the revision, not from the page content type, and lets a render failure through', async () => {
    const render = compute();
    await computePageViewArtifacts(render, viewRow({ contentType: 'artifact' }), actorId);
    expect(render).toHaveBeenCalledTimes(1);
    const failure = new Error('boom');
    await expect(
      computePageViewArtifacts(
        jest.fn(async () => Promise.reject(failure)),
        viewRow(),
        actorId,
      ),
    ).rejects.toBe(failure);
  });
});

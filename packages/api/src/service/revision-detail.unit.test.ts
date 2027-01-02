import type { RevisionDetailRow, RevisionReadScope } from 'src/repository/revision-repository';
import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';
import { createInMemoryRevisionDetailRepository, describeRevisionDetailRepositoryContract } from 'src/test/revision-detail-repository-contract';

import { createRevisionDetailService, createRevisionsByIdsService } from './revision-detail';

const actorId = 'e'.repeat(24);
const pageId = 'a'.repeat(24);
const id = 'b'.repeat(24);
const scope: RevisionReadScope = { pageId, canonicalRevisionIds: ['c'.repeat(24), 'd'.repeat(24)] };
const row = (rest: Partial<RevisionDetailRow> = {}): RevisionDetailRow => ({ id, path: '/p', body: '# hi', author: null, ...rest });

const detailOver = (overrides: { owner?: string | null; allowed?: boolean; row?: RevisionDetailRow | null } = {}) => {
  const findOwnerPageId = jest.fn(async (_ids: readonly string[]) => (overrides.owner === undefined ? pageId : overrides.owner));
  const findReachable = jest.fn(async (_scope: RevisionReadScope, _id: string) => (overrides.row === undefined ? row() : overrides.row));
  const authorizer = jest.fn<ReturnType<PageRevisionReadAuthorizer>, Parameters<PageRevisionReadAuthorizer>>(async () =>
    overrides.allowed === false ? { kind: 'hidden' } : { kind: 'allowed', scope },
  );
  const computeRenderArtifacts = jest.fn<ReturnType<ComputeRevisionRenderArtifacts>, Parameters<ComputeRevisionRenderArtifacts>>(async () => ({
    meta: { toc: [] },
    renderedAst: { type: 'root' },
    renderedAstArtifactKey: 'key',
  }));
  const getRevision = createRevisionDetailService({ revisions: { findOwnerPageId, findReachable }, authorizer, computeRenderArtifacts });
  return { getRevision, findOwnerPageId, findReachable, authorizer, computeRenderArtifacts };
};

const byIdsOver = (overrides: { owner?: string | null; allowed?: boolean; rows?: readonly RevisionDetailRow[] | null } = {}) => {
  const findOwnerPageId = jest.fn(async (_ids: readonly string[]) => (overrides.owner === undefined ? pageId : overrides.owner));
  const findManyReachable = jest.fn(async (_scope: RevisionReadScope, _ids: readonly string[]) => (overrides.rows === undefined ? [row()] : overrides.rows));
  const authorizer = jest.fn<ReturnType<PageRevisionReadAuthorizer>, Parameters<PageRevisionReadAuthorizer>>(async () =>
    overrides.allowed === false ? { kind: 'hidden' } : { kind: 'allowed', scope },
  );
  return {
    getRevisionsByIds: createRevisionsByIdsService({ revisions: { findOwnerPageId, findManyReachable }, authorizer }),
    findOwnerPageId,
    findManyReachable,
    authorizer,
  };
};

describe('revision detail service', () => {
  it('stops before authorization or content read when hidden', async () => {
    const noOwner = detailOver({ owner: null });
    expect(await noOwner.getRevision({ id, actorId })).toEqual({ kind: 'hidden' });
    expect(noOwner.authorizer).not.toHaveBeenCalled();
    expect(noOwner.findReachable).not.toHaveBeenCalled();

    const denied = detailOver({ allowed: false });
    expect(await denied.getRevision({ id, actorId })).toEqual({ kind: 'hidden' });
    expect(denied.findReachable).not.toHaveBeenCalled();
    expect(denied.computeRenderArtifacts).not.toHaveBeenCalled();

    const unreadable = detailOver({ row: null });
    expect(await unreadable.getRevision({ id, actorId })).toEqual({ kind: 'hidden' });
    expect(unreadable.findOwnerPageId).toHaveBeenCalledTimes(1);
    expect(unreadable.authorizer).toHaveBeenCalledTimes(1);
    expect(unreadable.computeRenderArtifacts).not.toHaveBeenCalled();

    const batchNoOwner = byIdsOver({ owner: null });
    expect(await batchNoOwner.getRevisionsByIds({ ids: [id], actorId })).toEqual({ kind: 'hidden' });
    expect(batchNoOwner.authorizer).not.toHaveBeenCalled();
    const batchDenied = byIdsOver({ allowed: false });
    expect(await batchDenied.getRevisionsByIds({ ids: [id], actorId })).toEqual({ kind: 'hidden' });
    expect(batchDenied.findManyReachable).not.toHaveBeenCalled();
    expect(await byIdsOver({ rows: null }).getRevisionsByIds({ ids: [id], actorId })).toEqual({ kind: 'hidden' });
  });

  it('passes the authorized scope unchanged and preserves batch rows', async () => {
    const single = detailOver({ row: row({ contentType: 'artifact' }) });
    expect(await single.getRevision({ id, actorId })).toEqual({ kind: 'ok', row: row({ contentType: 'artifact' }) });
    expect(single.findOwnerPageId).toHaveBeenCalledWith([id]);
    expect(single.authorizer).toHaveBeenCalledWith({ pageId, actorId });
    expect(single.findReachable.mock.calls[0][0]).toBe(scope);
    expect(single.findReachable.mock.calls[0][1]).toBe(id);

    const rows = [row({ id: '1'.repeat(24) }), row({ id: '2'.repeat(24) })];
    const ids = ['2'.repeat(24), '1'.repeat(24)];
    const batch = byIdsOver({ rows });
    const result = await batch.getRevisionsByIds({ ids, actorId });
    expect(result).toEqual({ kind: 'ok', rows });
    expect(result.kind === 'ok' && result.rows).toBe(rows);
    expect(batch.findOwnerPageId).toHaveBeenCalledWith(ids);
    expect(batch.authorizer).toHaveBeenCalledTimes(1);
    expect(batch.findManyReachable.mock.calls[0][0]).toBe(scope);
    expect(batch.findManyReachable.mock.calls[0][1]).toBe(ids);
  });

  it('renders only a reachable single markdown revision with the authorized page and viewer', async () => {
    for (const contentType of [undefined, null, 'markdown'] as const) {
      const stored = row({ contentType, meta: { toc: [] }, renderedAst: { type: 'root' }, rendererVersion: '1.0.0' });
      const subject = detailOver({ row: stored });
      const result = await subject.getRevision({ id, actorId });
      expect(subject.computeRenderArtifacts).toHaveBeenCalledTimes(1);
      expect(subject.computeRenderArtifacts).toHaveBeenCalledWith({
        storedMeta: stored.meta,
        storedAst: stored.renderedAst,
        body: stored.body,
        actor: { kind: 'user', userId: actorId },
        storedRendererVersion: '1.0.0',
        pageId,
      });
      expect(result).toEqual({ kind: 'ok', row: stored, artifacts: { meta: { toc: [] }, renderedAst: { type: 'root' }, renderedAstArtifactKey: 'key' } });
    }
    const artifact = detailOver({ row: row({ contentType: 'artifact' }) });
    expect(await artifact.getRevision({ id, actorId })).not.toHaveProperty('artifacts');
    expect(artifact.computeRenderArtifacts).not.toHaveBeenCalled();
  });

  it('propagates owner, authorization, content and render failures', async () => {
    const failure = new Error('boom');
    const reject = async () => {
      throw failure;
    };
    const base = detailOver();
    const authorizer = base.authorizer;
    const make = (
      parts: Partial<Parameters<typeof createRevisionDetailService>[0]['revisions']> & {
        auth?: PageRevisionReadAuthorizer;
        render?: ComputeRevisionRenderArtifacts;
      },
    ) =>
      createRevisionDetailService({
        revisions: { findOwnerPageId: base.findOwnerPageId, findReachable: base.findReachable, ...parts },
        authorizer: parts.auth ?? authorizer,
        computeRenderArtifacts: parts.render ?? base.computeRenderArtifacts,
      });
    await expect(make({ findOwnerPageId: reject })({ id, actorId })).rejects.toBe(failure);
    expect(base.authorizer).not.toHaveBeenCalled();
    await expect(make({ auth: reject })({ id, actorId })).rejects.toBe(failure);
    expect(base.findReachable).not.toHaveBeenCalled();
    await expect(make({ findReachable: reject })({ id, actorId })).rejects.toBe(failure);
    expect(base.computeRenderArtifacts).not.toHaveBeenCalled();
    await expect(make({ render: reject })({ id, actorId })).rejects.toBe(failure);

    const many = createRevisionsByIdsService({
      revisions: { findOwnerPageId: base.findOwnerPageId, findManyReachable: reject },
      authorizer,
    });
    await expect(many({ ids: [id], actorId })).rejects.toBe(failure);
  });
});

describeRevisionDetailRepositoryContract('in-memory', async (fixture) => ({
  repository: createInMemoryRevisionDetailRepository(fixture),
  cleanup: async () => {},
}));

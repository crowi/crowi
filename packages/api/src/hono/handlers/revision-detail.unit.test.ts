import type { RenderedAstValue } from '@crowi/api-contract';

import type { RevisionDetailRow } from 'src/repository/revision-repository';
import type { GetRevision, GetRevisionsByIds } from 'src/service/revision-detail';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';
import { toNormalizedPageUser } from 'src/util/response-fields';
import { toRevisionBaseResponse } from 'src/util/revision-response';

import { handleRevisionDetail, handleRevisionsByIds, revisionDetailFailure, revisionsByIdsFailure } from './revision-detail';

const actorId = 'e'.repeat(24);
const id = 'b'.repeat(24);
const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
const row = (rest: Partial<RevisionDetailRow> = {}): RevisionDetailRow => ({ id, path: '/p', body: 'hello', author: null, ...rest });
const idPick: PickRenderedAstShape = () => undefined;
const envelope: RenderedAstValue = { astVersion: 1, root: { type: 'root', children: [] } };

describe('revision detail http handlers', () => {
  it('validates detail and csv inputs before calling the service', async () => {
    const getRevision = jest.fn<ReturnType<GetRevision>, Parameters<GetRevision>>();
    const getRevisionsByIds = jest.fn<ReturnType<GetRevisionsByIds>, Parameters<GetRevisionsByIds>>();
    const bad = (message: string) => ({ status: 400, body: { error: { code: 'INVALID_REQUEST', message } } });

    expect(await handleRevisionDetail({ id: 'ABC', actorId }, getRevision, idPick)).toEqual(bad('Invalid revision id'));
    expect(await handleRevisionsByIds({ ids: ' , ,', actorId }, getRevisionsByIds)).toEqual(bad('ids is required'));
    const eleven = Array.from({ length: 11 }, () => id).join(',');
    expect(await handleRevisionsByIds({ ids: eleven, actorId }, getRevisionsByIds)).toEqual(bad('ids must contain at most 10 entries'));
    expect(await handleRevisionsByIds({ ids: `${id},${id.toUpperCase()}`, actorId }, getRevisionsByIds)).toEqual(bad('ids contains an invalid revision id'));
    expect(getRevision).not.toHaveBeenCalled();
    expect(getRevisionsByIds).not.toHaveBeenCalled();

    getRevisionsByIds.mockResolvedValue({ kind: 'ok', rows: [] });
    const ten = Array.from({ length: 10 }, () => id).join(',');
    await handleRevisionsByIds({ ids: ` ${id} ,, ${id}${',' + ten.split(',').slice(0, 8).join(',')}`, actorId }, getRevisionsByIds);
    expect(getRevisionsByIds).toHaveBeenCalledWith({ ids: Array.from({ length: 10 }, () => id), actorId });
    getRevision.mockResolvedValue({ kind: 'hidden' });
    expect(await handleRevisionDetail({ id, actorId }, getRevision, idPick)).toEqual({
      status: 404,
      body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
    });
    expect(getRevision).toHaveBeenCalledWith({ id, actorId });
  });

  it('projects only the legacy detail fields and normalizes authors', async () => {
    const input = row({
      format: null,
      createdAt: at,
      contentType: undefined,
      author: { id: 'c'.repeat(24), username: null, name: undefined, email: '-', image: '', createdAt: at, status: 1 },
      ...({ stage: 'x', page: 'y' } as object),
    });
    const frozen = JSON.stringify(input);
    const getRevisionsByIds: GetRevisionsByIds = async () => ({
      kind: 'ok',
      rows: [input, row({ id: 'd'.repeat(24), author: { id: 'f'.repeat(24), status: 4 }, editVia: null })],
    });
    const result = await handleRevisionsByIds({ ids: id, actorId }, getRevisionsByIds);
    expect(JSON.stringify(input)).toBe(frozen);
    if (result.status !== 200) throw new Error('expected 200');
    const [first, second] = result.body.revisions;
    expect(first).toEqual({
      _id: id,
      path: '/p',
      format: 'markdown',
      author: { _id: 'c'.repeat(24), id: 'c'.repeat(24), username: '', name: '', email: '', image: null, createdAt: at.toISOString() },
      createdAt: at.toISOString(),
      contentType: 'markdown',
      body: 'hello',
    });
    expect(Object.keys(first)).not.toContain('editVia');
    expect(second.editVia).toBeNull();
    expect(second.createdAt).toBe(new Date(0).toISOString());
    expect(second.author).toMatchObject({ deleted: true, username: '', email: '' });
    expect(toRevisionBaseResponse(row({ author: null })).author).toBeNull();
    expect(toNormalizedPageUser({ id: 'x' }).username).toBe('');
  });

  it('shapes a single markdown artifact through the supplied picker and omits it otherwise', async () => {
    const pick = jest.fn<ReturnType<PickRenderedAstShape>, Parameters<PickRenderedAstShape>>(() => envelope);
    const withArtifacts: GetRevision = async () => ({
      kind: 'ok',
      row: row(),
      artifacts: { meta: { toc: [] }, renderedAst: { type: 'root' }, renderedAstArtifactKey: 'k' },
    });
    const result = await handleRevisionDetail({ id, actorId, astVersion: 1 }, withArtifacts, pick);
    expect(pick).toHaveBeenCalledWith(1, { type: 'root' });
    if (result.status !== 200) throw new Error('expected 200');
    expect(result.body.revision).toMatchObject({ meta: { toc: [] }, renderedAst: envelope, renderedAstArtifactKey: 'k' });

    pick.mockClear();
    const bare = await handleRevisionDetail({ id, actorId }, async () => ({ kind: 'ok', row: row({ contentType: 'artifact' }) }), pick);
    expect(pick).not.toHaveBeenCalled();
    if (bare.status !== 200) throw new Error('expected 200');
    expect(JSON.parse(JSON.stringify(bare.body.revision))).not.toHaveProperty('renderedAst');
  });

  it('keeps detail and batch error messages and fallbacks', async () => {
    const fail = (message: string) => ({ status: 400, body: { error: { code: 'INVALID_REQUEST', message } } });
    expect(revisionDetailFailure(new Error('Page not found'))).toEqual(fail('Page not found'));
    expect(revisionDetailFailure(new Error(''))).toEqual(fail('Failed to fetch revision'));
    expect(revisionsByIdsFailure(new Error('Page is not granted for the user'))).toEqual(fail('Page is not granted for the user'));
    expect(revisionsByIdsFailure(new Error(''))).toEqual(fail('Failed to fetch revisions'));

    const boom = new Error('pick failed');
    await expect(
      handleRevisionDetail(
        { id, actorId },
        async () => ({ kind: 'ok', row: row(), artifacts: { renderedAst: {} } }),
        () => {
          throw boom;
        },
      ),
    ).rejects.toBe(boom);
    const service = new Error('service failed');
    await expect(
      handleRevisionsByIds({ ids: id, actorId }, async () => {
        throw service;
      }),
    ).rejects.toBe(service);
  });
});

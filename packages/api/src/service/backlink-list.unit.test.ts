import type { BacklinkReadRow, BacklinkRepository } from 'src/repository/backlink-repository';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import type { PageReadAuthorizer } from 'src/service/page-read-authorizer';
import { toBacklinkResponse } from 'src/util/backlink-list-response';

import { createBacklinkListService } from './backlink-list';

const ACTOR = 'a'.repeat(24);
const TARGET = 'b'.repeat(24);
const ALLOWED_TARGET = 'c'.repeat(24);

const scopeFor = (actorId: string, over: Partial<PageListReadScope> = {}): PageListReadScope =>
  ({ actorId, lifecycle: 'any', kind: 'legacy', authority: 'legacy', ...over }) as PageListReadScope;

const rowOf = (n: number, over: Partial<Extract<BacklinkReadRow, { kind: 'row' }>> = {}): BacklinkReadRow => ({
  kind: 'row',
  id: `e${n}`,
  fromPage: { id: `p${n}`, path: `/from/${n}` },
  fromRevision: { id: `r${n}`, author: null },
  storedUpdatedAt: new Date(1000 * (100 - n)),
  ...over,
});

const build = (
  over: Partial<{
    authorize: PageReadAuthorizer;
    issue: PageListReadAuthorizer;
    rows: readonly BacklinkReadRow[] | (() => never);
  }> = {},
) => {
  const calls: string[] = [];
  const authorizer = jest.fn<ReturnType<PageReadAuthorizer>, Parameters<PageReadAuthorizer>>(async (input) => {
    calls.push('authorize');
    return over.authorize ? over.authorize(input) : { kind: 'allowed', pageId: ALLOWED_TARGET };
  });
  const listAuthorizer = jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(async (input) => {
    calls.push('scope');
    return over.issue ? over.issue(input) : scopeFor(input.actorId, { lifecycle: input.lifecycle });
  });
  const listReadableByTarget = jest.fn<ReturnType<BacklinkRepository['listReadableByTarget']>, Parameters<BacklinkRepository['listReadableByTarget']>>(
    async () => {
      calls.push('list');
      if (typeof over.rows === 'function') return over.rows();
      return over.rows ?? [];
    },
  );
  const service = createBacklinkListService({ authorizer, listAuthorizer, backlinks: { listReadableByTarget } });
  return { service, calls, authorizer, listAuthorizer, listReadableByTarget };
};

describe('backlink list service', () => {
  it.each([
    ['hidden', async () => ({ kind: 'hidden' as const })],
    ['forbidden', async () => ({ kind: 'forbidden' as const })],
    [
      'a failure',
      async (): Promise<never> => {
        throw new Error('authorization broke');
      },
    ],
  ])('hides target refusals and an authorizer failure before listing (%s)', async (_label, authorize) => {
    const { service, calls, listAuthorizer, listReadableByTarget } = build({ authorize });
    await expect(service({ actorId: ACTOR, pageId: TARGET, limit: 20, offset: 0 })).resolves.toEqual({ kind: 'hidden' });
    expect(calls).toEqual(['authorize']);
    expect(listAuthorizer).not.toHaveBeenCalled();
    expect(listReadableByTarget).not.toHaveBeenCalled();
  });

  it('lists the allowed target with the actor scope and trims the lookahead', async () => {
    const all = [rowOf(1), rowOf(2), rowOf(3)];
    const { service, calls, authorizer, listAuthorizer, listReadableByTarget } = build({ rows: all });
    const result = await service({ actorId: ACTOR, pageId: TARGET, limit: 2, offset: 5 });

    expect(calls).toEqual(['authorize', 'scope', 'list']);
    expect(authorizer).toHaveBeenCalledWith({ pageId: TARGET, actorId: ACTOR });
    expect(listAuthorizer).toHaveBeenCalledWith({ actorId: ACTOR, lifecycle: 'any' });
    expect(listReadableByTarget).toHaveBeenCalledTimes(1);
    const [targetId, scope, window] = listReadableByTarget.mock.calls[0];
    expect(targetId).toBe(ALLOWED_TARGET);
    expect(scope).toBe(await listAuthorizer.mock.results[0].value);
    expect(window).toEqual({ offset: 5, fetchLimit: 3 });
    expect(result).toEqual({ kind: 'ok', rows: [all[0], all[1]], hasNext: true });
  });

  it.each([
    [0, 20, false],
    [2, 2, false],
    [3, 2, true],
  ])('answers %i fetched rows at limit %i with hasNext %s, keeping the order', async (count, limit, hasNext) => {
    const all = Array.from({ length: count }, (_, i) => rowOf(i));
    const { service } = build({ rows: all });
    const result = await service({ actorId: ACTOR, pageId: TARGET, limit, offset: 0 });
    expect(result).toEqual({ kind: 'ok', rows: all.slice(0, limit), hasNext });
  });

  it.each([
    ['another actor', { actorId: 'd'.repeat(24) }],
    ['another lifecycle', { lifecycle: 'live' as const }],
  ])('propagates a scope issued for %s without listing', async (_label, override) => {
    const { service, listReadableByTarget } = build({ issue: async (input) => scopeFor(input.actorId, { lifecycle: input.lifecycle, ...override }) });
    await expect(service({ actorId: ACTOR, pageId: TARGET, limit: 1, offset: 0 })).rejects.toThrow();
    expect(listReadableByTarget).not.toHaveBeenCalled();
  });

  it('propagates unexpected list authorization and repository failures', async () => {
    const scopeFailure = new Error('scope broke');
    const failedScope = build({
      issue: async () => {
        throw scopeFailure;
      },
    });
    await expect(failedScope.service({ actorId: ACTOR, pageId: TARGET, limit: 1, offset: 0 })).rejects.toBe(scopeFailure);
    expect(failedScope.listReadableByTarget).not.toHaveBeenCalled();

    const listFailure = new Error('list broke');
    const failedList = build({
      rows: () => {
        throw listFailure;
      },
    });
    await expect(failedList.service({ actorId: ACTOR, pageId: TARGET, limit: 1, offset: 0 })).rejects.toBe(listFailure);
  });

  it('passes a denied scope and returns an empty page', async () => {
    const denied = (input: { actorId: string }) => scopeFor(input.actorId, { kind: 'denied' });
    const { service, listReadableByTarget } = build({ issue: async (input) => denied(input) });
    await expect(service({ actorId: ACTOR, pageId: TARGET, limit: 20, offset: 0 })).resolves.toEqual({ kind: 'ok', rows: [], hasNext: false });
    expect(listReadableByTarget.mock.calls[0][1]).toMatchObject({ kind: 'denied' });
  });
});

describe('backlink response mapper', () => {
  const asRow = (updated: unknown) => rowOf(1, { storedUpdatedAt: updated });
  const updatedAt = (stored: unknown) => toBacklinkResponse(asRow(stored), TARGET).updatedAt;

  it('maps only selected rows with the legacy timestamp conversion', () => {
    const date = new Date('2026-01-02T03:04:05.000Z');
    expect(updatedAt(date)).toBe('2026-01-02T03:04:05.000Z');
    expect(updatedAt('not an iso value')).toBe('not an iso value');
    expect(updatedAt('2026-01-02')).toBe('2026-01-02');
    for (const empty of [undefined, null, 0, '', false]) expect(updatedAt(empty)).toBe(new Date(0).toISOString());
    expect(updatedAt(12345)).toBe('12345');
    const throwing = new Date(Number.NaN);
    expect(() => updatedAt(throwing)).toThrow();
    expect(() => toBacklinkResponse({ kind: 'invalid-id' }, TARGET)).toThrow();
  });

  it('does not evaluate the timestamp of a row the window trimmed', async () => {
    const poison = new Date(Number.NaN);
    const rows = [rowOf(1), rowOf(2, { storedUpdatedAt: poison }), { kind: 'invalid-id' } as BacklinkReadRow];
    const { service } = build({ rows });
    const result = await service({ actorId: ACTOR, pageId: TARGET, limit: 1, offset: 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.hasNext).toBe(true);
    expect(result.rows.map((row) => toBacklinkResponse(row, TARGET)._id)).toEqual(['e1']);

    const second = await build({ rows }).service({ actorId: ACTOR, pageId: TARGET, limit: 2, offset: 0 });
    if (second.kind !== 'ok') throw new Error('expected ok');
    expect(() => second.rows.map((row) => toBacklinkResponse(row, TARGET))).toThrow();
  });

  it('shapes the public backlink from plain sources', () => {
    const response = toBacklinkResponse(
      rowOf(1, { fromRevision: { id: 'r1', author: { id: 'u1', username: 'alice', name: 'Alice', image: null, status: 1 } } }),
      TARGET,
    );
    expect(response).toMatchObject({
      _id: 'e1',
      page: TARGET,
      fromPage: { _id: 'p1', path: '/from/1' },
      fromRevision: { _id: 'r1', author: { _id: 'u1', id: 'u1', username: 'alice', name: 'Alice', email: '', image: null } },
    });
    expect(Object.keys(response).sort()).toEqual(['_id', 'fromPage', 'fromRevision', 'page', 'updatedAt']);
  });
});

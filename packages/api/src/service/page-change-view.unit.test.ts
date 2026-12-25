import type { RevisionDetailRow, RevisionReadScope } from 'src/repository/revision-repository';
import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';

import {
  CHANGE_VIEW_MAX_REBUILD_BODY_BYTES,
  createPageChangeViewService,
  type PageChangeViewAuthorizer,
  type PageChangeViewBody,
  type PageChangeViewDeps,
  type ResolvePendingRenderNodes,
} from './page-change-view';
import { CHANGE_VIEW_MAX_NODES, CHANGE_VIEW_MAX_OUTPUT_BYTES } from './rendered-ast-diff';

const actorId = 'e'.repeat(24);
const pageId = 'a'.repeat(24);
const currentId = 'c'.repeat(24);
const baseId = 'b'.repeat(24);
const scope: RevisionReadScope = { pageId, canonicalRevisionIds: [currentId] };

const paragraph = (value: string) => ({ type: 'paragraph', children: [{ type: 'text', value }] });
const tree = (...values: string[]) => ({ type: 'root', children: values.map(paragraph) });
const row = (rest: Partial<RevisionDetailRow> = {}): RevisionDetailRow => ({
  id: currentId,
  path: '/p',
  body: 'body',
  author: null,
  renderedAst: tree('current'),
  rendererVersion: RENDERER_PIPELINE_VERSION,
  ...rest,
});
const baseRow = (rest: Partial<RevisionDetailRow> = {}) => row({ id: baseId, renderedAst: tree('old'), ...rest });

type Setup = Partial<{
  allowed: boolean;
  current: RevisionDetailRow | null;
  base: RevisionDetailRow | null;
  compute: ComputeRevisionRenderArtifacts;
  resolvePending: ResolvePendingRenderNodes;
  now: () => number;
}>;

const setup = (over: Setup = {}) => {
  const rows = new Map<string, RevisionDetailRow | null>([
    [currentId, over.current === undefined ? row() : over.current],
    [baseId, over.base === undefined ? baseRow() : over.base],
  ]);
  const findReachable = jest.fn(async (_scope: RevisionReadScope, id: string) => rows.get(id) ?? null);
  const authorizer = jest.fn<ReturnType<PageChangeViewAuthorizer>, Parameters<PageChangeViewAuthorizer>>(async () =>
    over.allowed === false ? { kind: 'hidden' } : { kind: 'allowed', scope, currentRevisionId: currentId },
  );
  // Like the real renderer: serves the stored tree, or renders the body into one paragraph.
  const computeRenderArtifacts = jest.fn<ReturnType<ComputeRevisionRenderArtifacts>, Parameters<ComputeRevisionRenderArtifacts>>(
    over.compute ?? (async ({ storedAst, body }) => ({ renderedAst: storedAst === undefined ? tree(body) : storedAst })),
  );
  const resolvePendingRenderNodes = jest.fn<ReturnType<ResolvePendingRenderNodes>, Parameters<ResolvePendingRenderNodes>>(
    over.resolvePending ?? (async (ast) => ({ ast, changed: false })),
  );
  const deps: PageChangeViewDeps = { authorizer, revisions: { findReachable }, computeRenderArtifacts, resolvePendingRenderNodes, now: over.now };
  const run = async (baseRevisionId = baseId) => createPageChangeViewService(deps)({ pageId, baseRevisionId, actorId });
  const body = async (baseRevisionId = baseId): Promise<PageChangeViewBody> => {
    const result = await run(baseRevisionId);
    if (result.kind !== 'ok') throw new Error('hidden');
    return result.body;
  };
  return { run, body, findReachable, computeRenderArtifacts, resolvePendingRenderNodes };
};

const unchangedCurrent = [{ kind: 'unchanged', node: paragraph('current'), inline: false }];

describe('page change view service', () => {
  it('reads no revision when the page is hidden, and hides an unreachable current pointer', async () => {
    const denied = setup({ allowed: false });
    expect(await denied.run()).toEqual({ kind: 'hidden' });
    expect(denied.findReachable).not.toHaveBeenCalled();
    expect(await setup({ current: null }).run()).toEqual({ kind: 'hidden' });
  });

  it('answers a missing, foreign or unreachable base with one identical base_unavailable', async () => {
    const { body } = setup({ base: null });
    const missing = await body();
    expect(missing).toMatchObject({ mode: 'full', reason: 'base_unavailable', blocks: unchangedCurrent, changedBlocks: 0 });
    expect(await body('d'.repeat(24))).toEqual(missing);
  });

  it('answers no_change for base equal to current, reading it once', async () => {
    const { body, findReachable } = setup();
    expect(await body(currentId)).toMatchObject({ mode: 'full', reason: 'no_change', blocks: unchangedCurrent, changedBlocks: 0 });
    expect(findReachable).toHaveBeenCalledTimes(1);
  });

  it('answers no_change, never changes with 0 blocks, when only ignored properties differ', async () => {
    const heading = (id: string, line: string) => ({
      type: 'root',
      children: [
        { type: 'heading', depth: 2, children: [{ type: 'text', value: 'T' }], data: { hProperties: { id, 'data-source-line': line } } },
        { type: 'list', ordered: false, spread: id === 't', children: [] },
      ],
    });
    const { body } = setup({ current: row({ renderedAst: heading('t', '1') }), base: baseRow({ renderedAst: heading('t-1', '3') }) });
    expect(await body()).toMatchObject({ mode: 'full', reason: 'no_change', changedBlocks: 0 });
  });

  it('answers not_markdown without the current body for an artifact current, with it for an artifact base', async () => {
    const artifactCurrent = setup({ current: row({ contentType: 'html' }) });
    expect(await artifactCurrent.body()).toMatchObject({ mode: 'full', reason: 'not_markdown', blocks: [] });
    expect(artifactCurrent.computeRenderArtifacts).not.toHaveBeenCalled();
    expect(await setup({ base: baseRow({ contentType: 'html' }) }).body()).toMatchObject({ reason: 'not_markdown', blocks: unchangedCurrent });
  });

  it('answers ast_unavailable instead of failing when a tree cannot be had', async () => {
    const stale = baseRow({ renderedAst: undefined, rendererVersion: undefined });
    expect(await setup({ base: { ...stale, body: '' } }).body()).toMatchObject({ reason: 'ast_unavailable', blocks: unchangedCurrent });
    const throwing = setup({
      base: stale,
      compute: async ({ storedAst }) => {
        if (storedAst === undefined) throw new Error('boom');
        return { renderedAst: storedAst };
      },
    });
    expect(await throwing.body()).toMatchObject({ reason: 'ast_unavailable', blocks: unchangedCurrent });
    const notRoot = setup({ base: stale, compute: async ({ storedAst }) => ({ renderedAst: storedAst }) });
    expect(await notRoot.body()).toMatchObject({ reason: 'ast_unavailable' });
    expect(await setup({ compute: async () => ({ renderedAst: null }) }).body()).toMatchObject({ reason: 'ast_unavailable', blocks: [] });
    const nullStored = setup({ base: baseRow({ renderedAst: null }) });
    expect(await nullStored.body()).toMatchObject({ reason: 'ast_unavailable' });
    expect(nullStored.resolvePendingRenderNodes).not.toHaveBeenCalled();
    const retryThrows = setup({
      resolvePending: async () => {
        throw new Error('boom');
      },
    });
    expect(await retryThrows.body()).toMatchObject({ reason: 'ast_unavailable', blocks: unchangedCurrent });
  });

  it('propagates a failed render of the current revision', async () => {
    const { run } = setup({
      compute: async () => {
        throw new Error('render failed');
      },
    });
    await expect(run()).rejects.toThrow('render failed');
  });

  it('uses a fresh stored base tree as is, rebuilds a stale one, and reports the renderer version', async () => {
    const fresh = setup();
    expect((await fresh.body()).rendererVersion).toBe(RENDERER_PIPELINE_VERSION);
    expect(fresh.computeRenderArtifacts).toHaveBeenCalledTimes(1);
    expect(fresh.resolvePendingRenderNodes).toHaveBeenCalledWith(tree('old'), { kind: 'user', userId: actorId }, pageId);

    const stale = setup({ base: baseRow({ rendererVersion: '0.1.0', renderedAst: undefined, body: 'rebuilt' }) });
    const result = await stale.body();
    expect(stale.computeRenderArtifacts).toHaveBeenCalledTimes(2);
    expect(stale.resolvePendingRenderNodes).not.toHaveBeenCalled();
    expect(result.blocks[0].previous).toEqual(paragraph('rebuilt'));
  });

  it('retries a pending diagram in the stored base before comparing, without touching the stored document', async () => {
    const rendered = {
      type: 'html',
      value: '<img src="data:image/svg+xml;base64,AA==">',
      data: { g: 1, crowiDiagram: { kind: 'mermaid', image: { base64: 'AA==' } } },
    };
    const stored = { type: 'root', children: [{ type: 'code', lang: 'mermaid', value: 'graph', data: { renderPending: true } }] };
    const frozen = JSON.stringify(stored);
    const { body } = setup({
      current: row({ renderedAst: { type: 'root', children: [rendered] } }),
      base: baseRow({ renderedAst: stored }),
      resolvePending: async () => ({ ast: { type: 'root', children: [rendered] }, changed: true }),
    });
    expect(await body()).toMatchObject({ reason: 'no_change' });
    expect(JSON.stringify(stored)).toBe(frozen);
  });

  it('does not rebuild a base body over the size cap', async () => {
    const { body, computeRenderArtifacts } = setup({
      base: baseRow({ renderedAst: undefined, body: 'あ'.repeat(CHANGE_VIEW_MAX_REBUILD_BODY_BYTES / 3 + 1) }),
    });
    expect(await body()).toMatchObject({ mode: 'full', reason: 'too_large', blocks: unchangedCurrent });
    expect(computeRenderArtifacts).toHaveBeenCalledTimes(1);
  });

  it('answers too_large for too many nodes without diffing, and for too large an output', async () => {
    // A passed deadline would answer `timeout` if the diff ran at all.
    let tick = 0;
    const manyNodes = setup({ base: baseRow({ renderedAst: tree(...Array(CHANGE_VIEW_MAX_NODES / 2).fill('x')) }), now: () => (tick += 10_000) });
    expect(await manyNodes.body()).toMatchObject({ reason: 'too_large', blocks: unchangedCurrent });
    const bulky = setup({ base: baseRow({ renderedAst: tree('y'.repeat(CHANGE_VIEW_MAX_OUTPUT_BYTES)) }) });
    expect(await bulky.body()).toMatchObject({ mode: 'full', reason: 'too_large', blocks: unchangedCurrent, changedBlocks: 0 });
  });

  it('maps the diff budget outcomes to pair_limit and timeout', async () => {
    let tick = 0;
    expect(await setup({ now: () => (tick += 10_000) }).body()).toMatchObject({ mode: 'full', reason: 'timeout', blocks: unchangedCurrent });
    // Every paragraph pair fills a token table of about 900 cells.
    const values = (prefix: string) => tree(...Array.from({ length: 100 }, (_, i) => Array.from({ length: 15 }, (_, j) => `${prefix}${i}w${j}`).join(' ')));
    const exhausted = setup({ current: row({ renderedAst: values('a') }), base: baseRow({ renderedAst: values('b') }), now: () => 0 });
    expect(await exhausted.body()).toMatchObject({ mode: 'full', reason: 'pair_limit' });
  });

  it('counts the non-unchanged blocks, and leaves reason null only in changes mode', async () => {
    const { body } = setup({ current: row({ renderedAst: tree('same', 'current') }), base: baseRow({ renderedAst: tree('same') }) });
    const result = await body();
    expect(result).toMatchObject({ mode: 'changes', reason: null, changedBlocks: 1 });
    expect(result.blocks.map((block) => block.kind)).toEqual(['unchanged', 'added']);
  });
});

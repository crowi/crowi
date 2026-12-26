/**
 * What changed in a Page since an earlier Revision, as rendered blocks. Reads only: the current Revision is the
 * one the authorization snapshot points at, and the base Revision is read within the same scope, so a Revision
 * of another Page, an unreachable one and a missing one are indistinguishable.
 */
import type { ChangeViewReason } from '@crowi/api-contract';
import type { RenderActor } from '@crowi/plugin-api';
import Debug from 'debug';

import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import type { RevisionDetailRow, RevisionReadScope, RevisionRepository } from 'src/repository/revision-repository';
import {
  type AstRoot,
  blocksByteLength,
  CHANGE_VIEW_DIFF_BUDGET_MS,
  CHANGE_VIEW_MAX_NODES,
  CHANGE_VIEW_MAX_OUTPUT_BYTES,
  CHANGE_VIEW_MAX_PAIRS,
  countAstNodes,
  type DiffBlock,
  diffRenderedAst,
  isAstRoot,
} from 'src/service/rendered-ast-diff';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';

export const CHANGE_VIEW_MAX_REBUILD_BODY_BYTES = 131_072;

const debug = Debug('crowi:service:page-change-view');

export type PageChangeViewInput = Readonly<{ pageId: string; baseRevisionId: string; actorId: string }>;

export type PageChangeViewBody = Readonly<{
  currentRevisionId: string;
  rendererVersion: string;
  mode: 'changes' | 'full';
  reason: ChangeViewReason | null;
  blocks: readonly DiffBlock[];
  changedBlocks: number;
}>;

export type PageChangeViewResult = { kind: 'hidden' } | { kind: 'ok'; body: PageChangeViewBody };
export type GetPageChangeView = (input: PageChangeViewInput) => Promise<PageChangeViewResult>;

export type PageChangeViewAuthorizer = (input: {
  pageId: string;
  actorId: string;
}) => Promise<{ kind: 'hidden' } | { kind: 'allowed'; scope: RevisionReadScope; currentRevisionId: string }>;

export type ResolvePendingRenderNodes = (storedAst: unknown, actor: RenderActor, pageId: string) => Promise<{ ast: unknown; changed: boolean }>;

export type PageChangeViewDeps = Readonly<{
  authorizer: PageChangeViewAuthorizer;
  revisions: Pick<RevisionRepository, 'findReachable'>;
  computeRenderArtifacts: ComputeRevisionRenderArtifacts;
  resolvePendingRenderNodes: ResolvePendingRenderNodes;
  now?: () => number;
}>;

const isMarkdown = (row: RevisionDetailRow): boolean => (row.contentType ?? 'markdown') === 'markdown';

export const createPageChangeViewService = (deps: PageChangeViewDeps): GetPageChangeView => {
  const now = deps.now ?? (() => Date.now());

  const render = (row: RevisionDetailRow, actor: RenderActor, pageId: string) =>
    deps.computeRenderArtifacts({
      storedMeta: row.meta,
      storedAst: row.renderedAst,
      body: row.body,
      actor,
      storedRendererVersion: row.rendererVersion,
      pageId,
    });

  /** The base Revision's tree under the running renderer, or the reason it cannot be had. */
  const baseTree = async (row: RevisionDetailRow, actor: RenderActor, pageId: string): Promise<{ root: AstRoot } | { reason: ChangeViewReason }> => {
    try {
      let root: unknown;
      if (row.renderedAst !== undefined && row.rendererVersion === RENDERER_PIPELINE_VERSION) {
        if (!isAstRoot(row.renderedAst)) return { reason: 'ast_unavailable' };
        // Without the retry, a diagram that failed when the base was saved would read as changed.
        root = (await deps.resolvePendingRenderNodes(row.renderedAst, actor, pageId)).ast;
      } else {
        if (row.body === '') return { reason: 'ast_unavailable' };
        if (Buffer.byteLength(row.body, 'utf8') > CHANGE_VIEW_MAX_REBUILD_BODY_BYTES) return { reason: 'too_large' };
        root = (await render(row, actor, pageId)).renderedAst;
      }
      return isAstRoot(root) ? { root } : { reason: 'ast_unavailable' };
    } catch (err) {
      debug('base tree failed for revision %s: %O', row.id, err);
      return { reason: 'ast_unavailable' };
    }
  };

  return async ({ pageId, baseRevisionId, actorId }) => {
    const authorized = await deps.authorizer({ pageId, actorId });
    if (authorized.kind !== 'allowed') return { kind: 'hidden' };
    const { scope, currentRevisionId } = authorized;
    const current = await deps.revisions.findReachable(scope, currentRevisionId);
    if (current === null) return { kind: 'hidden' };

    let currentBlocks: DiffBlock[] = [];
    const answer = (body: Pick<PageChangeViewBody, 'mode' | 'reason' | 'blocks' | 'changedBlocks'>): PageChangeViewResult => ({
      kind: 'ok',
      body: { currentRevisionId, rendererVersion: RENDERER_PIPELINE_VERSION, ...body },
    });
    const full = (reason: ChangeViewReason) => answer({ mode: 'full', reason, blocks: currentBlocks, changedBlocks: 0 });

    if (!isMarkdown(current)) return full('not_markdown');

    const actor: RenderActor = { kind: 'user', userId: actorId };
    const currentRoot = (await render(current, actor, scope.pageId)).renderedAst;
    if (!isAstRoot(currentRoot)) return full('ast_unavailable');
    currentBlocks = currentRoot.children.map((node) => ({ kind: 'unchanged', node, inline: false }));

    if (baseRevisionId === currentRevisionId) return full('no_change');
    const base = await deps.revisions.findReachable(scope, baseRevisionId);
    if (base === null) return full('base_unavailable');
    if (!isMarkdown(base)) return full('not_markdown');

    const tree = await baseTree(base, actor, scope.pageId);
    if ('reason' in tree) return full(tree.reason);
    if (countAstNodes(tree.root) + countAstNodes(currentRoot) > CHANGE_VIEW_MAX_NODES) return full('too_large');

    const outcome = diffRenderedAst(tree.root, currentRoot, { now, deadlineAt: now() + CHANGE_VIEW_DIFF_BUDGET_MS, maxPairs: CHANGE_VIEW_MAX_PAIRS });
    if (outcome.kind !== 'ok') return full(outcome.kind);
    const changedBlocks = outcome.blocks.filter((block) => block.kind !== 'unchanged').length;
    if (changedBlocks === 0) return full('no_change');
    if (blocksByteLength(outcome.blocks, CHANGE_VIEW_MAX_OUTPUT_BYTES) > CHANGE_VIEW_MAX_OUTPUT_BYTES) return full('too_large');
    return answer({ mode: 'changes', reason: null, blocks: outcome.blocks, changedBlocks });
  };
};

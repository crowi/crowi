import { type PageCallerAccess, PageCallerAccessSchema, PageSchema, PageWithCallerAccessSchema, PageWithRevisionSchema } from '@crowi/api-contract';
import type { CodeBlockRenderer, PluginLogger, RenderActor } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type { PluginRenderCacheModel } from 'src/models/plugin-render-cache';
import type { RevisionMetaContent } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { renderFallbackCard } from 'src/renderer/core/link-card/render-card';
import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import { computePageViewArtifacts } from 'src/service/page-view';
import { crowi } from 'src/test/setup';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import { createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { toPageMutationResponse } from './page-mutation-response';
import { toPageViewResponse } from './page-view-response';
import { pickRenderedAstShape } from './rendered-ast-negotiation';
import {
  computeRevisionRenderArtifactsAsync,
  type EnrichedPage,
  hasProjectedRevision,
  isPopulatedRevision,
  isPopulatedRevisionListRow,
  type PageLike,
  type PopulatedRevision,
  pageToListRowResponse,
  pageToResponse,
  populatePageRelationData,
  toPageMutationRowSource,
  toPageViewRowSource,
  toRevisionResponse,
} from './page-response';

const TEST_ACTOR: RenderActor = { kind: 'system' };
const silentLogger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * `computeRevisionRenderArtifactsAsync` — the read-path fallback that fills in
 * meta + renderedAst for revisions whose stored artifacts are absent or stale.
 *
 * Focus here is the version-mismatch RECOMPUTE branch (section C of the
 * TOC-rework fix): when the stored `renderedAst` is from an older pipeline
 * version, the read path re-renders the AST (heading ids slugged from the
 * STRIPPED heading text). The served `meta.toc` must track THAT recomputed AST
 * — not the stored, raw-derived toc — or a legacy `<font>` heading would ship
 * an `anchorId` that no longer matches any rendered heading `id` (broken TOC
 * jump / scroll-spy). The fresh (current-version) path must stay unchanged.
 */

// Pull the first heading's `hProperties.id` out of a recomputed mdast tree so
// we can assert the served toc anchorId equals the rendered heading id.
function firstHeadingId(ast: unknown): string | undefined {
  const root = ast as { children?: Array<{ type?: string; data?: { hProperties?: { id?: unknown } } }> };
  const heading = root.children?.find((c) => c.type === 'heading');
  const id = heading?.data?.hProperties?.id;
  return typeof id === 'string' ? id : undefined;
}

describe('computeRevisionRenderArtifactsAsync — toc tracks the AST it is served with (section C)', () => {
  // A pre-0.7.0 revision with an inline-HTML heading. The STORED toc carries
  // the legacy raw-derived anchorId (`workspace-の作成` is the stripped slug
  // today; the legacy one would have been derived differently / left raw). We
  // assert the SERVED toc matches the recomputed heading id regardless.
  const BODY = '### <font color="1a73e8">Workspace の作成</font>';

  // Complete Phase-2 meta (all 4 fields present) so only the AST is stale.
  const STORED_META: RevisionMetaContent = {
    toc: [{ level: 3, text: '<font color="1a73e8">Workspace の作成</font>', anchorId: 'stale-legacy-raw-anchor' }],
    wikiLinks: [],
    mentions: [],
    codeBlockLanguages: [],
  };

  // A stored AST blob whose heading id is the legacy raw-derived one — proves
  // we do NOT serve it on the stale path (we recompute instead).
  const STALE_STORED_AST = {
    type: 'root',
    children: [{ type: 'heading', depth: 3, data: { hProperties: { id: 'stale-legacy-raw-anchor' } }, children: [] }],
  };

  it('serves the recomputed toc whose anchorId matches the recomputed heading id (stale AST)', async () => {
    const result = await computeRevisionRenderArtifactsAsync(
      crowi,
      STORED_META,
      STALE_STORED_AST,
      BODY,
      TEST_ACTOR,
      '0.6.0', // older than RENDERER_PIPELINE_VERSION → recompute
    );

    // The AST is recomputed (not the stale stored one).
    const renderedHeadingId = firstHeadingId(result.renderedAst);
    expect(renderedHeadingId).toBeTruthy();
    expect(renderedHeadingId).not.toBe('stale-legacy-raw-anchor');

    // The served toc anchorId equals the recomputed heading id — the whole
    // point of the fix.
    expect(result.meta?.toc).toHaveLength(1);
    expect(result.meta?.toc?.[0].anchorId).toBe(renderedHeadingId);

    // Sanity: the recomputed anchor is the stripped slug, not the raw one.
    expect(result.meta?.toc?.[0].anchorId).toBe('workspace-の作成');
  });

  it('keeps stored-wins for the OTHER meta fields on the recompute path', async () => {
    const storedWithLinks: RevisionMetaContent = {
      toc: STORED_META.toc,
      wikiLinks: [{ raw: '/kept/link', target: '/kept/link' }],
      mentions: [],
      codeBlockLanguages: [],
    };
    const result = await computeRevisionRenderArtifactsAsync(crowi, storedWithLinks, STALE_STORED_AST, BODY, TEST_ACTOR, '0.6.0');
    // toc is recomputed, but the stored wikiLinks survive.
    expect(result.meta?.wikiLinks).toEqual([{ raw: '/kept/link', target: '/kept/link' }]);
    expect(result.meta?.toc?.[0].anchorId).toBe('workspace-の作成');
  });

  it('leaves the fresh (current-version) path byte-identical — stored toc + stored AST win', async () => {
    const result = await computeRevisionRenderArtifactsAsync(
      crowi,
      STORED_META,
      STALE_STORED_AST, // here it is the FRESH AST (version matches)
      BODY,
      TEST_ACTOR,
      RENDERER_PIPELINE_VERSION,
    );
    // Fresh path: the stored AST + stored toc are returned verbatim, no recompute.
    expect(result.renderedAst).toBe(STALE_STORED_AST);
    expect(result.meta?.toc).toBe(STORED_META.toc);
    expect(result.meta?.toc?.[0].anchorId).toBe('stale-legacy-raw-anchor');
  });

  it('treats a missing rendererVersion as STALE (RFC-0023 §13 — the missing-version special case is removed; rebuild rendered-ast backfills)', async () => {
    const result = await computeRevisionRenderArtifactsAsync(crowi, STORED_META, STALE_STORED_AST, BODY, TEST_ACTOR /* no version */);
    // Stale path: the AST is recomputed on the fly, NOT served verbatim.
    expect(result.renderedAst).not.toBe(STALE_STORED_AST);
    // ...and the toc comes from the recompute too (toc tracks the AST source).
    expect(result.meta?.toc?.[0]?.anchorId).not.toBe('stale-legacy-raw-anchor');
  });
});

// feature-backlink-raw-space-metadata — the spec explicitly calls out that
// the "meta を持たない古い revision" on-the-fly fallback (revision.ts's
// `meta?: RevisionMetaContent`) must also populate the new field, not just
// the save-time path already covered in revision.test.ts.
describe('computeRevisionRenderArtifactsAsync — rawSpaceLinks on the fully-legacy fallback path (feature-backlink-raw-space-metadata)', () => {
  it('a revision with NO stored meta at all still gets rawSpaceLinks filled in via the on-the-fly recompute', async () => {
    const result = await computeRevisionRenderArtifactsAsync(
      crowi,
      undefined, // pre-Phase-2 revision: no stored meta whatsoever
      undefined, // and no stored renderedAst either
      '[label](/legacy raw space doc)',
      TEST_ACTOR,
    );
    expect(result.meta?.rawSpaceLinks).toEqual(['/legacy raw space doc']);
  });

  it('stored meta that predates this field (no rawSpaceLinks key) still counts as "complete" — no forced recompute', async () => {
    // `metaIsComplete` intentionally does NOT gate on `rawSpaceLinks` (see
    // that constant's comment in page-response.ts) — otherwise every
    // pre-existing revision would be forced through an on-the-fly
    // recompute on its very next read.
    const preExistingMeta: RevisionMetaContent = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [] };
    const freshAst = { type: 'root', children: [] };
    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        preExistingMeta,
        freshAst,
        '[label](/should not be recomputed)',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION,
      );
      expect(runRenderSpy).not.toHaveBeenCalled();
      expect(result.renderedAst).toBe(freshAst);
      expect(result.meta?.rawSpaceLinks).toBeUndefined();
    } finally {
      runRenderSpy.mockRestore();
    }
  });
});

describe('computeRevisionRenderArtifactsAsync — renderPending marker scan on the astIsFresh path (feature-plugin-renderer-mermaid spec §5)', () => {
  const COMPLETE_META: RevisionMetaContent = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [] };
  const PLUGIN = '@crowi/plugin-fixture-pending-scan';

  it('a stored AST with no renderPending marker anywhere is returned as the exact same object (no clone, no redispatch attempted, full pipeline never re-run)', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const storedAst = {
      type: 'root',
      children: [{ type: 'code', lang: 'mermaid', value: 'flowchart TD\n  A --> B' }], // no `data.renderPending` — the vast majority case
    };
    // AC "マーカーの無い大多数のケースで runPipeline/runRender 相当が一切
    // 呼ばれないこと" — spy directly on the renderer's `runRender` (the
    // only full-pipeline entry point `computeRevisionRenderArtifactsAsync`
    // has access to) rather than relying on reference-identity alone.
    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        COMPLETE_META,
        storedAst,
        'body unused on the fresh path',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION,
        pageId,
      );
      // Reference equality (not just deep equality) — proves the fast path
      // returned the input object untouched rather than cloning + walking
      // it (which `redispatchPendingCodeBlocks` would require).
      expect(result.renderedAst).toBe(storedAst);
      expect(runRenderSpy).not.toHaveBeenCalled();
    } finally {
      runRenderSpy.mockRestore();
    }
  });

  it('a stored AST WITH a renderPending marker is resolved via a scoped redispatch, and the ORIGINAL stored object is left unmutated', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const renderer: CodeBlockRenderer = {
      cacheVersion: 1,
      admissionControl: { maxConcurrentGlobal: 4, maxConcurrentPerUser: 2, queueDepth: 200 },
      render: (info) => ({ html: `<img alt="Mermaid diagram" src="data:image/svg+xml;base64,${Buffer.from(info.source).toString('base64')}">`, ttlSec: 3600 }),
    };
    crowi.getRenderer().registry.addCodeBlockRenderer('mermaid-pending-scan-fixture', renderer, PLUGIN, silentLogger);

    const storedAst = {
      type: 'root',
      children: [{ type: 'code', lang: 'mermaid-pending-scan-fixture', value: 'flowchart TD\n  A --> B', data: { renderPending: true } }],
    };
    const PluginRenderCache = crowi.model('PluginRenderCache') as unknown as PluginRenderCacheModel;
    await PluginRenderCache.deleteMany({ pageId: new Types.ObjectId(pageId) }).exec();

    const result = await computeRevisionRenderArtifactsAsync(
      crowi,
      COMPLETE_META,
      storedAst,
      'body unused on the fresh path',
      TEST_ACTOR,
      RENDERER_PIPELINE_VERSION,
      pageId,
    );

    // The returned AST reflects the resolved node...
    const resultRoot = result.renderedAst as { children: Array<{ type: string; value?: string }> };
    expect(resultRoot.children[0].type).toBe('html');
    expect(resultRoot.children[0].value).toContain('<img');
    // ...but the ORIGINAL stored object (what `Revision.renderedAst`
    // still points at) was never mutated — spec §5: "Revision.renderedAst
    // 自体への書き戻しはしない".
    expect((storedAst.children[0] as { type: string }).type).toBe('code');
    expect((storedAst.children[0] as { data: { renderPending: boolean } }).data.renderPending).toBe(true);

    const doc = await PluginRenderCache.findOne({ pageId: new Types.ObjectId(pageId) })
      .lean()
      .exec();
    expect(doc).toBeTruthy();
  });

  it('a stored AST whose code node has no marker at all (pre-Mermaid-activation content) is left completely untouched', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const storedAst = { type: 'root', children: [{ type: 'code', lang: 'some-other-lang', value: 'plain code, never touched by this feature' }] };
    const result = await computeRevisionRenderArtifactsAsync(
      crowi,
      COMPLETE_META,
      storedAst,
      'body unused on the fresh path',
      TEST_ACTOR,
      RENDERER_PIPELINE_VERSION,
      pageId,
    );
    expect(result.renderedAst).toBe(storedAst);
    expect((result.renderedAst as { children: Array<{ type: string }> }).children[0].type).toBe('code');
  });

  // feature-plugin-renderer-mermaid Phase 3 (spec §9): the PlantUML
  // sanitizer swap + output class rename (`plantuml-embed` →
  // `diagram-embed plantuml-embed`) bumped ONLY the plugin's own
  // `cacheVersion` (a `PluginRenderCache`-lookup-only escape hatch) —
  // `RENDERER_PIPELINE_VERSION` (this file's own `version` argument) was
  // deliberately left untouched. A `Revision.renderedAst` written before
  // this Phase therefore still embeds the OLD sanitizer's HTML string
  // (old class, old regex-stripped output) verbatim; nothing re-renders
  // it until the page is next saved. This pins that specific regression
  // scenario, though the underlying mechanism (astIsFresh ⇒ verbatim
  // stored-AST passthrough, no pipeline re-run) is already exercised
  // generically above and in the `renderPending` describe block.
  it('a stored AST embedding legacy pre-Phase-3 PlantUML output (old sanitizer, old `plantuml-embed`-only class) is served byte-identical and never re-rendered', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const legacyPlantumlHtml = '<div class="plantuml-embed"><svg><path d="M0 0 L1 1"/></svg></div>';
    const storedAst = { type: 'root', children: [{ type: 'html', value: legacyPlantumlHtml }] };
    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        COMPLETE_META,
        storedAst,
        'body unused on the fresh path',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION, // unchanged by Phase 3 — this stays the "fresh" path
        pageId,
      );
      expect(result.renderedAst).toBe(storedAst);
      expect((result.renderedAst as { children: Array<{ value: string }> }).children[0].value).toBe(legacyPlantumlHtml);
      expect(runRenderSpy).not.toHaveBeenCalled();
    } finally {
      runRenderSpy.mockRestore();
    }
  });

  // feature-plugin-renderer-mermaid Phase 4 (spec §9/§10): wiring
  // @crowi/plugin-renderer-mermaid into apps/crowi-runner activates the
  // plugin for NEW code-block-dispatch calls from the moment this Phase
  // deploys — that change deliberately left `RENDERER_PIPELINE_VERSION`
  // untouched (a plain, new-bundled-plugin addition would ordinarily
  // warrant a "minor" bump per this constant's own doc comment in
  // version.ts, but spec §9 explicitly carved out an exception for
  // Mermaid/PlantUML specifically to avoid a version-bump-driven
  // recompute of every unrelated revision on next read).
  // feature-renderer-plugin-boundary Phase 3 DOES bump it (0.8.0 ->
  // 0.9.0): emoji becoming a hard-coded core pipeline transform and
  // link-card becoming a core-reserved embed tag are exactly the
  // "new bundled transform/plugin" category `version.ts`'s policy
  // comment defines as a minor bump — no carve-out applies to them.
  // feature-page-link-space-paths Phase 2 bumps it again (0.9.0 ->
  // 0.10.0): the new raw-space-link recovery transform
  // (`renderer/core/raw-space-links.ts`) is likewise a new bundled
  // transform added to `buildCorePlugins`.
  // RFC-0023 bumps it to 1.0.0 (MAJOR): producers now stamp typed
  // sidecars onto their `html` nodes, and pre-1.0 stored ASTs — which
  // lack them — must be invalidated wholesale so `rebuild rendered-ast`
  // (util/rebuild-rendered-ast.ts) re-renders every current revision.
  // feature-renderer-frontmatter bumps it again (1.0.0 -> 1.1.0): the
  // new `core/frontmatter.ts` transform (`makeFrontmatterPlugin`) is a
  // new-bundled-transform minor bump per this constant's own policy —
  // same rollout as every bump since 1.0.0 (RFC-0023 removed the
  // missing-version freshness special case), so a stored AST with an
  // older `rendererVersion` recomputes per read rather than staying a
  // `thematicBreak` + paragraph until saved.
  // GitHub Alerts bumps it again (1.1.0 -> 1.2.0) for the same reason:
  // `core/github-alerts.ts`'s `makeGithubAlertsPlugin` is another new
  // bundled transform, and its rendering likewise arrives on next read
  // rather than next save.
  // feature-renderer-break-normalization bumps it again (1.2.0 -> 1.3.0):
  // `core/break-normalization.ts`'s `remarkNormalizeHtmlBreaks` is another
  // new bundled transform (a bare `<br>` `html` node in an uncontaminated
  // paragraph/heading/tableCell phrasing subtree becomes a canonical
  // `break`), and its rendering likewise arrives on next read rather than
  // next save.
  // Pinned here so an accidental future bump/no-bump alongside an
  // unrelated change is caught immediately.
  // feature-html-sanitizer-web bumps it to 2.0.0 (major): producers stamp
  // `data.g = 1` on every generated `html` node, which an older stored AST
  // lacks, so it recomputes per read.
  // 2.0.1 (patch): PlantUML SVG became an `<img>` data URL, so a stored AST
  // still holding inline SVG must recompute per read.
  it('RENDERER_PIPELINE_VERSION is 2.0.1 (PlantUML SVG embedded as an image, patch bump)', () => {
    expect(RENDERER_PIPELINE_VERSION).toBe('2.0.1');
  });

  it('recomputes a 1.3.0-stored AST on read so generated html carries data.g = 1, leaving the stored AST object untouched', async () => {
    const body = 'See https://example.com/foo\n\n```ts\nconst x = 1;\n```\n';
    const storedAst = { type: 'root', children: [{ type: 'code', lang: 'ts', value: 'const x = 1;' }] };
    const before = structuredClone(storedAst);

    const result = await computeRevisionRenderArtifactsAsync(crowi, undefined, storedAst, body, TEST_ACTOR, '1.3.0');

    const recomputed = result.renderedAst as { children: Array<{ type: string; data?: { g?: unknown } }> };
    expect(recomputed).not.toBe(storedAst);
    const htmlNodes = recomputed.children.filter((c) => c.type === 'html');
    for (const node of htmlNodes) expect(node.data?.g).toBe(1);
    expect(storedAst).toEqual(before);
  });

  // The concrete read-path half of that bump: a revision saved by a
  // 1.1.0 process holds an ordinary `blockquote` AST, and the first read
  // served by a 1.2.0 process must hand back the recomputed alert
  // without touching either the stored AST object or the document
  // behind it.
  it('recomputes a 1.1.0-stored ordinary blockquote into a crowiAlert on read, leaving the stored AST object untouched', async () => {
    const alertBody = '> [!NOTE]\n> body\n';
    const storedAst = {
      type: 'root',
      children: [{ type: 'blockquote', children: [{ type: 'paragraph', children: [{ type: 'text', value: '[!NOTE]' }] }] }],
    };
    const before = structuredClone(storedAst);

    const result = await computeRevisionRenderArtifactsAsync(crowi, undefined, storedAst, alertBody, TEST_ACTOR, '1.1.0');

    const recomputed = result.renderedAst as { children: Array<{ type: string; variant?: string }> };
    expect(recomputed).not.toBe(storedAst);
    expect(recomputed.children[0].type).toBe('crowiAlert');
    expect(recomputed.children[0].variant).toBe('note');
    // The read path is a pure projection: no in-place upgrade of the
    // caller's stored blob (and, one level up, no DB write-back).
    expect(storedAst).toEqual(before);
  });

  // The concrete read-path half of the 1.2.0 -> 1.3.0 bump: a revision
  // saved by a 1.2.0 process holds a bare `html("<br>")` node, and the
  // first read served by a 1.3.0 process must hand back the recomputed
  // `break` without touching either the stored AST object or the
  // document behind it.
  it('recomputes a 1.2.0-stored bare `html("<br>")` table cell into `break` on read, leaving the stored AST object untouched', async () => {
    const tableBody = '| h |\n| --- |\n| a<br>b |\n';
    const storedAst = {
      type: 'root',
      children: [
        {
          type: 'table',
          align: [null],
          children: [
            { type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'h' }] }] },
            {
              type: 'tableRow',
              children: [
                {
                  type: 'tableCell',
                  children: [
                    { type: 'text', value: 'a' },
                    { type: 'html', value: '<br>' },
                    { type: 'text', value: 'b' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const before = structuredClone(storedAst);

    const result = await computeRevisionRenderArtifactsAsync(crowi, undefined, storedAst, tableBody, TEST_ACTOR, '1.2.0');

    const recomputed = result.renderedAst as { children: Array<{ children: Array<{ children: Array<{ type: string }> }> }> };
    expect(recomputed).not.toBe(storedAst);
    const cell = recomputed.children[0].children[1].children[0] as unknown as { children: Array<{ type: string }> };
    expect(cell.children.map((c) => c.type)).toEqual(['text', 'break', 'text']);
    // The read path is a pure projection: no in-place upgrade of the
    // caller's stored blob (and, one level up, no DB write-back).
    expect(storedAst).toEqual(before);
  });

  // Registers a diagram-shaped CodeBlockRenderer (feature-renderer-plugin-
  // boundary Phase 2 §1/§4 — converted off the real
  // `@crowi/plugin-renderer-mermaid` import onto a local fake with the
  // same registration SHAPE `apps/crowi-runner`'s boot sequence uses via
  // registerRenderer, spec §10) into the SAME registry
  // computeRevisionRenderArtifactsAsync reads from
  // (crowi.getRenderer().registry), then proves that a Revision saved
  // BEFORE this Phase (no CodeBlockRenderer existed for 'mermaid' yet, so
  // the fenced block is still a raw, un-dispatched `code` node with no
  // `renderPending` marker) is served byte-identical on the fresh
  // (matching-version) path — still a plain code block, never dispatched
  // to the now-live renderer — until the author explicitly re-saves the
  // page. This is strictly stronger than the generic
  // no-marker-untouched test earlier in this describe block: that test
  // has NO 'mermaid' renderer registered at all, so it cannot show that
  // the renderer's mere presence in a live registry doesn't retroactively
  // reprocess old content.
  it('registering a diagram CodeBlockRenderer (post-Phase-4 wiring) does not retroactively touch a pre-existing, un-dispatched ```mermaid code node — it stays a plain code block until re-saved', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const renderer: CodeBlockRenderer = {
      cacheVersion: 2,
      admissionControl: { maxConcurrentGlobal: 4, maxConcurrentPerUser: 2, queueDepth: 200 },
      render: (info) => ({
        html: `<img class="diagram-embed mermaid-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready" alt="Mermaid diagram" src="data:image/svg+xml;base64,${Buffer.from(info.source).toString('base64')}">`,
        ttlSec: 3600,
      }),
    };
    crowi.getRenderer().registry.addCodeBlockRenderer('mermaid', renderer, '@crowi/plugin-renderer-mermaid', silentLogger);

    const storedAst = {
      type: 'root',
      children: [{ type: 'code', lang: 'mermaid', value: 'flowchart TD\n  A --> B' }], // pre-Phase-4 content — never dispatched, no marker
    };
    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        COMPLETE_META,
        storedAst,
        'body unused on the fresh path',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION,
        pageId,
      );
      expect(result.renderedAst).toBe(storedAst);
      const codeNode = (result.renderedAst as { children: Array<{ type: string; lang?: string }> }).children[0];
      expect(codeNode.type).toBe('code');
      expect(codeNode.lang).toBe('mermaid');
      expect(runRenderSpy).not.toHaveBeenCalled();
    } finally {
      runRenderSpy.mockRestore();
    }
  });
});

/**
 * feature-renderer-plugin-boundary Phase 3 spec §6.2/AC5/AC7 — "toggle
 * flips never retroactively rewrite a stored AST; a fully-resolved
 * current-version artifact returns verbatim". `security:linkCardEnabled`
 * is read live only inside the `card` `EmbedRenderer.render()` call
 * (`core/link-card/index.ts`), which the fresh (`astIsFresh &&
 * metaIsComplete`) read path never reaches at all — proven here the
 * same way the sibling Mermaid describe block above proves the
 * analogous code-block-dispatch claim: `runRender` (the ONLY entry
 * point that could re-dispatch an embed) is spied and asserted
 * un-called, and the returned AST is the exact same object reference
 * (not a clone / not re-serialized).
 */
describe('link-card toggle does not affect the stored renderedAst display contract (feature-renderer-plugin-boundary Phase 3 spec §6.2/AC5/AC7)', () => {
  const COMPLETE_META: RevisionMetaContent = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [] };
  const STORED_LINK_CARD_AST = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'html',
            value:
              '<figure class="crowi-link-card"><a class="crowi-link-card-link" href="https://example.test/x" target="_blank" rel="noopener noreferrer"><div class="crowi-link-card-body"><div class="crowi-link-card-title">Example</div></div></a></figure>',
          },
        ],
      },
    ],
  };

  afterEach(async () => {
    // Restore the default (a missing row already reads as enabled) so
    // this file doesn't leak a `false` value into a later test/file
    // sharing the same in-process Config cache.
    await crowi.model('Config').deleteMany({ ns: 'crowi', key: 'security:linkCardEnabled' }).exec();
    await crowi.getConfigService().load();
  });

  it.each([
    ['disabled (toggle flipped true -> false since the AST was saved)', false],
    ['enabled (toggle stayed true)', true],
  ])('a fully-resolved, current-version stored AST containing a rendered link card is returned VERBATIM — %s', async (_label, linkCardEnabled) => {
    await crowi.getConfigService().saveConfig('crowi', { 'security:linkCardEnabled': linkCardEnabled });

    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        COMPLETE_META,
        STORED_LINK_CARD_AST,
        'body unused on the fresh path',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION,
      );
      // Verbatim: same object reference, no re-render / re-dispatch.
      expect(result.renderedAst).toBe(STORED_LINK_CARD_AST);
      expect(runRenderSpy).not.toHaveBeenCalled();
    } finally {
      runRenderSpy.mockRestore();
    }
  });

  // The AC7 case the sibling `it.each` above does NOT cover: a stored AST
  // that already shows the unified fallback card (i.e. it was saved while
  // the toggle read `false`, or the original OGP fetch failed) must stay
  // the fallback card verbatim even after the toggle flips back to `true`
  // — reading a page must never retroactively "upgrade" a stored fallback
  // into a fresh OGP fetch. Uses the real `renderFallbackCard()` builder
  // (not a hand-typed literal) so this test tracks the actual HTML shape.
  const STORED_FALLBACK_LINK_CARD_AST = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'html',
            value: renderFallbackCard('https://example.test/unreachable'),
          },
        ],
      },
    ],
  };

  it.each([
    ['stayed disabled (toggle stayed false)', false],
    ['flipped false -> true since the AST was saved', true],
  ])('a fully-resolved, current-version stored AST containing the unified FALLBACK card is returned VERBATIM — %s', async (_label, linkCardEnabled) => {
    await crowi.getConfigService().saveConfig('crowi', { 'security:linkCardEnabled': linkCardEnabled });

    const runRenderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');
    try {
      const result = await computeRevisionRenderArtifactsAsync(
        crowi,
        COMPLETE_META,
        STORED_FALLBACK_LINK_CARD_AST,
        'body unused on the fresh path',
        TEST_ACTOR,
        RENDERER_PIPELINE_VERSION,
      );
      // Verbatim: same object reference, no re-render / re-dispatch (in
      // particular, no fresh OGP fetch attempt even when the toggle now
      // reads enabled).
      expect(result.renderedAst).toBe(STORED_FALLBACK_LINK_CARD_AST);
      expect(runRenderSpy).not.toHaveBeenCalled();
    } finally {
      runRenderSpy.mockRestore();
    }
  });
});

/**
 * RFC-0023 §14 — `renderedAstArtifactKey`: the identity of the AST
 * artifact a single response serves. Stable (`RENDERER_PIPELINE_VERSION`)
 * for a verbatim stored AST; a per-response nonce whenever the served
 * tree can differ from the stored one (pending-marker retry resolving,
 * freshness-mismatch on-the-fly recompute). The web render memo keys on
 * `[revisionId, renderedAstArtifactKey]`.
 */
describe('computeRevisionRenderArtifactsAsync — renderedAstArtifactKey (RFC-0023 §14)', () => {
  const COMPLETE_META: RevisionMetaContent = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [] };

  it('(a)(d) fresh verbatim: equals RENDERER_PIPELINE_VERSION and is stable across repeated reads (react-query refetches never re-render)', async () => {
    const storedAst = { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'stable' }] }] };
    const first = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, storedAst, 'unused', TEST_ACTOR, RENDERER_PIPELINE_VERSION);
    const second = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, storedAst, 'unused', TEST_ACTOR, RENDERER_PIPELINE_VERSION);
    expect(first.renderedAstArtifactKey).toBe(RENDERER_PIPELINE_VERSION);
    expect(second.renderedAstArtifactKey).toBe(RENDERER_PIPELINE_VERSION);
  });

  it('(b) a pending-marker retry that changes the tree yields a fresh nonce per response', async () => {
    const pageId = new Types.ObjectId().toHexString();
    const renderer: CodeBlockRenderer = {
      cacheVersion: 1,
      admissionControl: { maxConcurrentGlobal: 4, maxConcurrentPerUser: 2, queueDepth: 200 },
      render: () => ({ html: '<div class="resolved-artifact"></div>', ttlSec: 3600 }),
    };
    crowi.getRenderer().registry.addCodeBlockRenderer('artifactlang', renderer, '@crowi/test-artifact-plugin', silentLogger);

    const buildStored = () => ({
      type: 'root',
      children: [{ type: 'code', lang: 'artifactlang', value: 'x', data: { renderPending: true } }],
    });
    const first = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, buildStored(), 'unused', TEST_ACTOR, RENDERER_PIPELINE_VERSION, pageId);
    // The retry succeeded (renderer registered + healthy) — the served
    // tree differs from the stored one, so the key must be a nonce.
    const servedHtml = (first.renderedAst as { children: Array<{ type: string }> }).children[0];
    expect(servedHtml.type).toBe('html');
    expect(first.renderedAstArtifactKey).not.toBe(RENDERER_PIPELINE_VERSION);
    const second = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, buildStored(), 'unused', TEST_ACTOR, RENDERER_PIPELINE_VERSION, pageId);
    expect(second.renderedAstArtifactKey).not.toBe(first.renderedAstArtifactKey);
  });

  it('(c) a freshness-mismatch recompute (no pending marker anywhere) yields a fresh nonce per response', async () => {
    const staleAst = { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'old' }] }] };
    const first = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, staleAst, '# recompute me', TEST_ACTOR, '0.6.0');
    const second = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, staleAst, '# recompute me', TEST_ACTOR, '0.6.0');
    expect(first.renderedAstArtifactKey).toBeDefined();
    expect(first.renderedAstArtifactKey).not.toBe(RENDERER_PIPELINE_VERSION);
    expect(second.renderedAstArtifactKey).not.toBe(first.renderedAstArtifactKey);
  });

  it('no AST at all (empty body, nothing stored) → no key', async () => {
    const result = await computeRevisionRenderArtifactsAsync(crowi, COMPLETE_META, undefined, '', TEST_ACTOR);
    expect(result.renderedAst).toBeUndefined();
    expect(result.renderedAstArtifactKey).toBeUndefined();
  });
});

/**
 * feature-page-relations-collections D-2/AC-2/AC-4 — `pageToResponse`
 * projection and the `populatePageRelationData` response-boundary helper.
 */
describe('pageToResponse — D-2 projection always emits 3 required relation fields, never liker', () => {
  it('reads likerCount / seenUsersCount / isLiked directly off the EnrichedPage argument', () => {
    const page = {
      _id: new Types.ObjectId(),
      path: '/x',
      commentCount: 0,
      createdAt: new Date(),
      likerCount: 3,
      seenUsersCount: 2,
      isLiked: true,
    } as unknown as EnrichedPage;

    const response = pageToResponse(page);
    expect(response.likerCount).toBe(3);
    expect(response.seenUsersCount).toBe(2);
    expect(response.isLiked).toBe(true);
    expect('liker' in response).toBe(false);
  });

  it('emits 0 / 0 / false as real (queried) zero values, not a `?? 0` fallback default', () => {
    const page = {
      _id: new Types.ObjectId(),
      path: '/y',
      commentCount: 0,
      createdAt: new Date(),
      likerCount: 0,
      seenUsersCount: 0,
      isLiked: false,
    } as unknown as EnrichedPage;

    const response = pageToResponse(page);
    expect(response.likerCount).toBe(0);
    expect(response.seenUsersCount).toBe(0);
    expect(response.isLiked).toBe(false);
  });
});

describe('pageToResponse — the legacy ACL stays on the server', () => {
  it('page responses carry no grantedUsers', () => {
    const page = {
      _id: new Types.ObjectId(),
      path: '/acl',
      grant: 2,
      grantedUsers: [new Types.ObjectId()],
      createdAt: new Date(),
      likerCount: 0,
      seenUsersCount: 0,
      isLiked: false,
    } as unknown as EnrichedPage;

    expect('grantedUsers' in pageToResponse(page)).toBe(false);
    expect('grantedUsers' in pageToListRowResponse(page)).toBe(false);
  });
});

describe('RFC-0020 §1 — content type discriminator', () => {
  function makeRevision(overrides: Partial<PopulatedRevision> = {}): PopulatedRevision {
    return {
      _id: new Types.ObjectId(),
      path: '/x',
      body: 'body',
      format: 'markdown',
      createdAt: new Date(),
      ...overrides,
    };
  }

  function makePage(overrides: Partial<EnrichedPage> = {}): EnrichedPage {
    return {
      _id: new Types.ObjectId(),
      path: '/x',
      commentCount: 0,
      createdAt: new Date(),
      likerCount: 0,
      seenUsersCount: 0,
      isLiked: false,
      ...overrides,
    } as unknown as EnrichedPage;
  }

  it('AC-SC-1: toRevisionResponse normalizes a missing stored contentType to markdown without mutating the input', () => {
    const revision = makeRevision();
    const response = toRevisionResponse(revision);
    expect(response.contentType).toBe('markdown');
    expect(revision.contentType).toBeUndefined();
  });

  it('AC-SC-1: toRevisionResponse passes through an explicit artifact contentType', () => {
    const revision = makeRevision({ contentType: 'artifact' });
    const response = toRevisionResponse(revision);
    expect(response.contentType).toBe('artifact');
  });

  it('AC-SC-1: pageToResponse normalizes a missing Page hint to markdown without mutating the input', () => {
    const page = makePage();
    const response = pageToResponse(page);
    expect(response.contentType).toBe('markdown');
    expect((page as PageLike).contentType).toBeUndefined();
  });

  it('AC-SC-1: pageToResponse passes through an explicit artifact Page hint', () => {
    const page = makePage({ contentType: 'artifact' } as Partial<EnrichedPage>);
    const response = pageToResponse(page);
    expect(response.contentType).toBe('artifact');
  });

  it('AC-SC-7/AC-SC-2: toRevisionResponse omits meta/renderedAst/rendererVersion for an artifact Revision even when those fields are stored on it', () => {
    // `prepareRevision` never writes these onto an artifact Revision, but
    // the response contract doesn't lean on that as its only guard — a
    // row that reached this shape some other way (legacy data, a future
    // writer bug) must still never leak them into the response.
    const revision = makeRevision({
      contentType: 'artifact',
      meta: { toc: [{ text: 'Heading', anchorId: 'h', level: 1 }] },
      renderedAst: { type: 'root', children: [] },
      rendererVersion: '1.0.0',
    });
    const response = toRevisionResponse(revision, { withMeta: true, withRenderedAst: true });
    expect(response.contentType).toBe('artifact');
    expect(response.meta).toBeUndefined();
    expect(response.renderedAst).toBeUndefined();
    expect(response.rendererVersion).toBeUndefined();
    expect(response.body).toBe(revision.body);
  });

  it('AC-SC-7: the top-level Page hint and the nested selected Revision kind serialize independently', () => {
    // A historical page detail: the Page's current (latest) kind is
    // markdown, but the caller selected an older artifact Revision. Neither
    // value is derived from the other.
    const page = makePage({ contentType: 'markdown', revision: makeRevision({ contentType: 'artifact' }) } as Partial<EnrichedPage>);
    const response = pageToResponse(page);
    expect(response.contentType).toBe('markdown');
    if (!hasProjectedRevision(response)) throw new Error('expected a projected revision');
    expect(response.revision.contentType).toBe('artifact');
  });
});

describe('populatePageRelationData — C-PERF fixed bulk-query budget + D-2 in-place enrichment', () => {
  let Page: ReturnType<typeof crowi.model<'Page'>>;
  let Like: ReturnType<typeof crowi.model<'Like'>>;
  let Seen: ReturnType<typeof crowi.model<'Seen'>>;

  beforeAll(() => {
    Page = crowi.model('Page');
    Like = crowi.model('Like');
    Seen = crowi.model('Seen');
  });

  const fakeUser = (): UserDocument => ({ _id: new Types.ObjectId() }) as unknown as UserDocument;

  it('0 pages -> 0 queries, returns []', async () => {
    const likeSpy = jest.spyOn(Like, 'getCountsByPageIds');
    const seenSpy = jest.spyOn(Seen, 'getCountsByPageIds');
    const likedSpy = jest.spyOn(Like, 'getLikedPageIdsByUser');

    const result = await populatePageRelationData(crowi, [], fakeUser());

    expect(result).toEqual([]);
    expect(likeSpy).not.toHaveBeenCalled();
    expect(seenSpy).not.toHaveBeenCalled();
    expect(likedSpy).not.toHaveBeenCalled();
    likeSpy.mockRestore();
    seenSpy.mockRestore();
    likedSpy.mockRestore();
  });

  it('an authenticated viewer issues exactly 3 bulk queries (like counts, seen counts, viewer membership); no viewer issues exactly 2', async () => {
    const page = await Page.create({ path: `/page-response-test-${new Types.ObjectId()}` });
    try {
      const likeSpy = jest.spyOn(Like, 'getCountsByPageIds');
      const seenSpy = jest.spyOn(Seen, 'getCountsByPageIds');
      const likedSpy = jest.spyOn(Like, 'getLikedPageIdsByUser');

      await populatePageRelationData(crowi, [page], fakeUser());
      expect(likeSpy).toHaveBeenCalledTimes(1);
      expect(seenSpy).toHaveBeenCalledTimes(1);
      expect(likedSpy).toHaveBeenCalledTimes(1);

      likeSpy.mockClear();
      seenSpy.mockClear();
      likedSpy.mockClear();

      await populatePageRelationData(crowi, [page], null);
      expect(likeSpy).toHaveBeenCalledTimes(1);
      expect(seenSpy).toHaveBeenCalledTimes(1);
      expect(likedSpy).not.toHaveBeenCalled();

      likeSpy.mockRestore();
      seenSpy.mockRestore();
      likedSpy.mockRestore();
    } finally {
      await Page.deleteOne({ _id: page._id });
    }
  });

  it('bulk-query input is deduped by page id, but EVERY input element (including duplicate objects for the same page) is individually enriched', async () => {
    const page = await Page.create({ path: `/page-response-test-dup-${new Types.ObjectId()}` });
    try {
      const dup1: PageLike = { _id: page._id, path: page.path };
      const dup2: PageLike = { _id: page._id, path: page.path };
      const likeSpy = jest.spyOn(Like, 'getCountsByPageIds');

      const [enrichedDup1, enrichedDup2] = await populatePageRelationData(crowi, [dup1, dup2], null);

      expect(likeSpy.mock.calls[0][0]).toEqual([page._id.toString()]); // deduped to 1 id
      expect(enrichedDup1).not.toBe(enrichedDup2); // distinct objects
      expect(enrichedDup1.likerCount).toBe(0);
      expect(enrichedDup2.likerCount).toBe(0); // BOTH mutated, not just the first occurrence

      likeSpy.mockRestore();
    } finally {
      await Page.deleteOne({ _id: page._id });
    }
  });

  it("resolves real like/seen counts and the requesting viewer's own isLiked membership", async () => {
    const page = await Page.create({ path: `/page-response-test-real-${new Types.ObjectId()}` });
    const viewer = fakeUser();
    const otherUser = fakeUser();
    try {
      await Like.add(page._id, viewer._id);
      await Like.add(page._id, otherUser._id);
      await Seen.add(page._id, viewer._id);

      const [enrichedForViewer] = await populatePageRelationData(crowi, [page], viewer);
      expect(enrichedForViewer.likerCount).toBe(2);
      expect(enrichedForViewer.seenUsersCount).toBe(1);
      expect(enrichedForViewer.isLiked).toBe(true);

      const [enrichedForOther] = await populatePageRelationData(crowi, [page], otherUser);
      expect(enrichedForOther.likerCount).toBe(2);
      expect(enrichedForOther.isLiked).toBe(true);

      const [enrichedForStranger] = await populatePageRelationData(crowi, [page], fakeUser());
      expect(enrichedForStranger.isLiked).toBe(false);
    } finally {
      await Like.removeByPageId(page._id);
      await Seen.removeByPageId(page._id);
      await Page.deleteOne({ _id: page._id });
    }
  });
});

describe('list-row guard and serializer', () => {
  const revisionId = new Types.ObjectId();
  const author = { _id: new Types.ObjectId(), username: 'alice', name: 'Alice', email: 'a@example.com', createdAt: new Date() };
  const enriched = (revision: unknown) =>
    ({
      _id: new Types.ObjectId(),
      path: '/x',
      createdAt: new Date(),
      likerCount: 1,
      seenUsersCount: 2,
      isLiked: true,
      revision,
    }) as unknown as EnrichedPage;

  it('recognizes a populated revision without a body but not a bare id, null or undefined', () => {
    const lean = { _id: revisionId, path: '/x' };
    expect(isPopulatedRevisionListRow(lean)).toBe(true);
    expect(isPopulatedRevision(lean)).toBe(false);
    expect(isPopulatedRevisionListRow(revisionId)).toBe(false);
    expect(isPopulatedRevisionListRow(null)).toBe(false);
    expect(isPopulatedRevisionListRow(undefined)).toBe(false);
  });

  it('keeps the revision metadata and never emits body, meta or AST even when the input carries them', () => {
    const response = pageToListRowResponse(
      enriched({
        _id: revisionId,
        path: '/x',
        body: 'SECRET BODY',
        meta: { toc: [] },
        renderedAst: { type: 'root', children: [] },
        author,
        editVia: 'pat',
        contentType: 'artifact',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }),
    );
    const revision = response.revision as Record<string, unknown>;
    expect(revision._id).toBe(revisionId.toString());
    expect(revision.contentType).toBe('artifact');
    expect(revision.editVia).toBe('pat');
    expect(revision.author).toMatchObject({ username: 'alice' });
    for (const key of ['body', 'meta', 'renderedAst', 'renderedAstArtifactKey']) expect(Object.hasOwn(revision, key)).toBe(false);
    expect(response.likerCount).toBe(1);
  });

  it('defaults a legacy revision contentType to markdown, tolerates a missing author, and omits an unpopulated revision', () => {
    const legacy = pageToListRowResponse(enriched({ _id: revisionId, path: '/x' }));
    expect(legacy.revision).toMatchObject({ contentType: 'markdown', author: null, format: 'markdown' });
    expect(pageToListRowResponse(enriched(revisionId)).revision).toBeUndefined();
    expect(pageToListRowResponse(enriched(undefined)).revision).toBeUndefined();
  });
});

describe('pageToResponse — public projection', () => {
  const PAGE_ID = new Types.ObjectId('64b000000000000000000001');
  const REV_ID = new Types.ObjectId('64b000000000000000000002');
  const LATEST_ID = new Types.ObjectId('64b000000000000000000003');
  const USER_ID = new Types.ObjectId('64b000000000000000000004');
  const CREATED = new Date('2024-01-02T03:04:05.000Z');
  const UPDATED = new Date('2024-02-03T04:05:06.000Z');
  const ACCESS: PageCallerAccess = {
    authorityMode: 'model',
    accountLevel: 'edit',
    effectiveLevel: 'edit',
    operations: { readContent: true, addComment: true, editContent: true, revertRevision: false, writeAttachments: true, changePolicy: false },
  };

  const user = () => ({
    _id: USER_ID,
    username: 'alice',
    name: 'Alice',
    email: 'alice@example.com',
    image: null,
    createdAt: CREATED,
    status: 1,
    password: 'secret-hash',
    apiToken: 'tok',
    $__: { internal: true },
    __v: 3,
  });

  const revision = (overrides: Partial<PopulatedRevision> = {}) =>
    ({
      _id: REV_ID,
      path: '/proj',
      body: '# body',
      format: 'markdown',
      author: user(),
      createdAt: CREATED,
      meta: { toc: [{ text: 'h', anchorId: 'h', level: 1 }], secretInternal: 'x' },
      renderedAst: { type: 'root', children: [] },
      rendererVersion: '9.9.9',
      editVia: 'pat',
      contentType: 'markdown',
      page: PAGE_ID,
      parentRevisionId: LATEST_ID,
      savedBy: USER_ID,
      contributors: [USER_ID],
      message: 'm',
      __v: 1,
      ...overrides,
    }) as unknown as PopulatedRevision;

  const page = (overrides: Record<string, unknown> = {}) => {
    const base = {
      _id: PAGE_ID,
      path: '/proj',
      revision: revision(),
      redirectTo: null,
      status: 'published',
      grant: 1,
      grantedUsers: [USER_ID],
      creator: user(),
      lastUpdateUser: user(),
      commentCount: 2,
      extended: { custom: { nested: [1, 2] } },
      createdAt: CREATED,
      updatedAt: UPDATED,
      contentType: 'markdown',
      yjsState: Buffer.from('x'),
      effectiveAccessPolicyId: new Types.ObjectId(),
      accessGeneration: 4,
      historyTracking: 'on',
      __v: 7,
      likerCount: 5,
      seenUsersCount: 6,
      isLiked: true,
      latestRevision: LATEST_ID,
      ...overrides,
    };
    return base as unknown as EnrichedPage;
  };

  const PUBLIC_USER = {
    _id: USER_ID.toString(),
    id: USER_ID.toString(),
    username: 'alice',
    name: 'Alice',
    email: 'alice@example.com',
    image: null,
    createdAt: CREATED.toISOString(),
  };

  const json = (value: unknown) => JSON.parse(JSON.stringify(value));

  it('emits only public page, revision and user fields', () => {
    const response = json(pageToResponse(page(), { withMeta: true, withRenderedAst: true }));

    expect(response).toEqual({
      _id: PAGE_ID.toString(),
      path: '/proj',
      revision: {
        _id: REV_ID.toString(),
        path: '/proj',
        format: 'markdown',
        author: PUBLIC_USER,
        createdAt: CREATED.toISOString(),
        contentType: 'markdown',
        body: '# body',
        editVia: 'pat',
        meta: { toc: [{ text: 'h', anchorId: 'h', level: 1 }] },
        renderedAst: { type: 'root', children: [] },
        rendererVersion: '9.9.9',
      },
      redirectTo: null,
      status: 'published',
      grant: 1,
      creator: PUBLIC_USER,
      lastUpdateUser: PUBLIC_USER,
      commentCount: 2,
      extended: { custom: { nested: [1, 2] } },
      createdAt: CREATED.toISOString(),
      updatedAt: UPDATED.toISOString(),
      latestRevision: LATEST_ID.toString(),
      likerCount: 5,
      seenUsersCount: 6,
      isLiked: true,
      contentType: 'markdown',
    });
    expect(PageWithRevisionSchema.safeParse(response).success).toBe(true);
  });

  it('omits the Markdown-derived revision fields unless asked for', () => {
    const response = json(pageToResponse(page()));
    expect(Object.keys(response.revision).sort()).toEqual(['_id', 'author', 'body', 'contentType', 'createdAt', 'editVia', 'format', 'path']);
  });

  it('keeps the current revision id and counts on the original page', () => {
    // `toObject()` drops the dynamic properties, so they must be read off the original page.
    const withToObject = (dynamic: Record<string, unknown>) => {
      const plain = page({ latestRevision: undefined, likerCount: undefined, seenUsersCount: undefined, isLiked: undefined }) as unknown as Record<
        string,
        unknown
      >;
      return { ...plain, toObject: () => ({ ...plain }), ...dynamic } as unknown as EnrichedPage;
    };
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'ObjectId',
        { latestRevision: LATEST_ID, likerCount: 1, seenUsersCount: 2, isLiked: true },
        { latestRevision: LATEST_ID.toString(), likerCount: 1, seenUsersCount: 2, isLiked: true },
      ],
      [
        'string',
        { latestRevision: 'abc', likerCount: 0, seenUsersCount: 0, isLiked: false },
        { latestRevision: 'abc', likerCount: 0, seenUsersCount: 0, isLiked: false },
      ],
      ['absent', { likerCount: 3, seenUsersCount: 4, isLiked: false }, { likerCount: 3, seenUsersCount: 4, isLiked: false }],
    ];
    for (const [, dynamic, expected] of cases) {
      const response = json(pageToResponse(withToObject(dynamic)));
      expect(response).toMatchObject(expected);
      if (!('latestRevision' in expected)) expect('latestRevision' in response).toBe(false);
      // The displayed (past) revision and the latest one are distinct ids.
      if (expected.latestRevision) expect(response.revision._id).not.toBe(response.latestRevision);
    }
  });

  it('omits unpopulated revision refs and keeps legacy defaults', () => {
    const light = { _id: REV_ID, path: '/proj', createdAt: CREATED };
    for (const value of [REV_ID, null, undefined, light]) {
      const response = json(pageToResponse(page({ revision: value })));
      expect('revision' in response).toBe(false);
      expect(PageSchema.safeParse(response).success).toBe(true);
    }

    const legacy = json(
      pageToResponse(
        page({
          creator: USER_ID,
          lastUpdateUser: null,
          createdAt: undefined,
          updatedAt: undefined,
          contentType: undefined,
          status: undefined,
          redirectTo: undefined,
          commentCount: undefined,
          revision: revision({ contentType: undefined, format: undefined, createdAt: undefined }),
        }),
      ),
    );
    expect(legacy.creator).toBeNull();
    expect(legacy.lastUpdateUser).toBeNull();
    expect(legacy.createdAt).toBe(new Date(0).toISOString());
    expect('updatedAt' in legacy).toBe(false);
    expect('status' in legacy).toBe(false);
    expect(legacy.redirectTo).toBeNull();
    expect(legacy.commentCount).toBe(0);
    expect(legacy.contentType).toBe('markdown');
    expect(legacy.revision).toMatchObject({ contentType: 'markdown', format: 'markdown', createdAt: new Date(0).toISOString() });

    const deleted = json(pageToResponse(page({ creator: { ...user(), status: 4, username: undefined, email: undefined } })));
    expect(deleted.creator.deleted).toBe(true);
  });

  it('keeps explicit caller access and omits absent access', () => {
    const absent = json(pageToResponse(page()));
    expect('access' in absent).toBe(false);
    expect('access' in json(pageToResponse(page(), {}))).toBe(false);
    expect('access' in json(pageToResponse(page(), { access: undefined }))).toBe(false);

    const unknown = json(pageToResponse(page(), { access: null }));
    expect(unknown.access).toBeNull();
    expect(PageWithCallerAccessSchema.safeParse(unknown).success).toBe(true);

    const value = json(pageToResponse(page(), { access: ACCESS }));
    expect(value.access).toEqual(ACCESS);
    expect(PageCallerAccessSchema.safeParse(value.access).success).toBe(true);
    expect(PageWithCallerAccessSchema.safeParse(value).success).toBe(true);

    const projected = pageToResponse(page(), { access: ACCESS });
    expect(hasProjectedRevision(projected)).toBe(true);
    expect(hasProjectedRevision(pageToResponse(page({ revision: null })))).toBe(false);
  });
});

describe('populatePageRelationData — the model statics receive the same arguments through the shared relation read', () => {
  it('passes string page ids, the viewer as an ObjectId and a primary read to all three statics', async () => {
    const Like = crowi.model('Like');
    const Seen = crowi.model('Seen');
    const likeSpy = jest.spyOn(Like, 'getCountsByPageIds');
    const seenSpy = jest.spyOn(Seen, 'getCountsByPageIds');
    const likedSpy = jest.spyOn(Like, 'getLikedPageIdsByUser');
    const viewer = { _id: new Types.ObjectId() } as unknown as UserDocument;
    const first = new Types.ObjectId();
    const second = new Types.ObjectId();
    try {
      await populatePageRelationData(
        crowi,
        [
          { _id: first, path: '/a' },
          { _id: second, path: '/b' },
          { _id: first, path: '/a' },
        ],
        viewer,
      );
      const ids = [first.toString(), second.toString()];
      expect(likeSpy.mock.calls).toEqual([[ids, { readPreference: 'primary' }]]);
      expect(seenSpy.mock.calls).toEqual([[ids, { readPreference: 'primary' }]]);
      expect(likedSpy.mock.calls).toHaveLength(1);
      const [likedIds, actor, options] = likedSpy.mock.calls[0];
      expect(likedIds).toEqual(ids);
      expect(String(actor)).toBe(viewer._id.toString());
      expect(options).toEqual({ readPreference: 'primary' });
    } finally {
      likeSpy.mockRestore();
      seenSpy.mockRestore();
      likedSpy.mockRestore();
    }
  });
});

describe('toPageViewRowSource — the same page JSON as the document mapper', () => {
  const viewJson = (page: Parameters<typeof toPageViewRowSource>[0], relations = { likerCount: 0, seenUsersCount: 0, isLiked: false }) =>
    JSON.parse(
      JSON.stringify(
        toPageViewResponse({ kind: 'ok', row: toPageViewRowSource(page), relations, access: null, artifacts: null }, undefined, pickRenderedAstShape),
      ),
    );
  const documentJson = (page: EnrichedPage) => JSON.parse(JSON.stringify(pageToResponse(page, { withMeta: true, withRenderedAst: true, access: null })));

  it('is equal for a populated page with its users and revision, and carries the latest revision id', async () => {
    const { user, accessToken } = await createTestUser({ name: 'pvr', username: `pvr-${Date.now()}`, email: `pvr-${Date.now()}@example.test` });
    const created = await createPageViaApi(accessToken, `/user/${user.username}/pvr`, '# Head\n\ntext [[Link]]');
    const page = await crowi.model('Page').findPageByIdAndGrantedUser(created._id, user);
    const enriched = Object.assign(page, { likerCount: 0, seenUsersCount: 0, isLiked: false }) as unknown as EnrichedPage;
    expect(viewJson(page)).toEqual(documentJson(enriched));
    expect(viewJson(page).latestRevision).toBe(viewJson(page).revision._id);
  });

  it('is equal when the creator is a deleted user and when the revision is gone', async () => {
    const { user, accessToken } = await createTestUser({ name: 'pvr2', username: `pvr2-${Date.now()}`, email: `pvr2-${Date.now()}@example.test` });
    const created = await createPageViaApi(accessToken, `/user/${user.username}/pvr2`, 'text');
    const Page = crowi.model('Page');
    const page = await Page.findPageByIdAndGrantedUser(created._id, user);
    (page.creator as unknown as { status: number }).status = 4;
    const deleted = Object.assign(page, { likerCount: 0, seenUsersCount: 0, isLiked: false }) as unknown as EnrichedPage;
    expect(viewJson(page)).toEqual(documentJson(deleted));
    expect(viewJson(page).creator).toMatchObject({ deleted: true });

    const unpopulated = await Page.findOne({ _id: created._id });
    const bare = Object.assign(unpopulated as NonNullable<typeof unpopulated>, { likerCount: 0, seenUsersCount: 0, isLiked: false }) as unknown as EnrichedPage;
    expect(viewJson(unpopulated as NonNullable<typeof unpopulated>)).toEqual(documentJson(bare));
    expect(viewJson(unpopulated as NonNullable<typeof unpopulated>)).not.toHaveProperty('revision');
  });

  it('shared detail conversion preserves stored render source and legacy dates', async () => {
    const { user, accessToken } = await createTestUser({ name: 'pvr3', username: `pvr3-${Date.now()}`, email: `pvr3-${Date.now()}@example.test` });
    const created = await createPageViaApi(accessToken, `/user/${user.username}/pvr3`, '# Head\n\ntext');
    const Page = crowi.model('Page');
    const page = await Page.findPageByIdAndGrantedUser(created._id, user);
    const row = toPageViewRowSource(page);
    const mutation = toPageMutationRowSource(page);

    // The live Revision's stored AST is the same object, not a copy; meta comes from the plain revision.
    const live = page.revision as unknown as PopulatedRevision;
    expect(row.renderSource?.renderedAst).toBe(live.renderedAst);
    expect(row.revision?.renderedAst).toBe(live.renderedAst);
    expect(row.renderSource?.body).toBe(live.body);
    expect(row.revision?.meta).toEqual(row.renderSource?.meta);
    // The mutation row is the view row's common part: same base and revision, no render properties.
    expect(mutation.revision).toEqual(expect.objectContaining({ id: row.revision?.id, body: row.revision?.body }));
    for (const key of ['meta', 'renderedAst', 'rendererVersion', 'renderSource']) expect(mutation).not.toHaveProperty(key);
    expect(mutation.revision).not.toHaveProperty('renderedAst');
    expect(mutation.createdAt).toEqual(row.createdAt);

    // A legacy row without dates keeps both projections at null, and a missing Revision leaves both without one.
    const bare = (await Page.findOne({ _id: created._id })) as NonNullable<Awaited<ReturnType<typeof Page.findOne>>>;
    bare.set('createdAt', undefined);
    bare.set('updatedAt', undefined);
    expect(toPageViewRowSource(bare)).toMatchObject({ createdAt: null, updatedAt: null, revision: null, renderSource: null });
    expect(toPageMutationRowSource(bare)).toMatchObject({ createdAt: null, updatedAt: null });
    expect(toPageMutationRowSource(bare)).not.toHaveProperty('revision');
  });

  it('preserves populated revisions without stored meta', async () => {
    const stamp = Date.now();
    const { user, accessToken } = await createTestUser({ name: 'pvr4', username: `pvr4-${stamp}`, email: `pvr4-${stamp}@example.test` });
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const relations = { likerCount: 1, seenUsersCount: 2, isLiked: false };
    const legacy = await createPageViaApi(accessToken, `/user/${user.username}/pvr4-md`, '# Legacy Heading\n\nbody text');
    const artifactBody = '<html><body>artifact</body></html>';
    const artifactPage = await Page.create({
      path: `/user/${user.username}/pvr4-artifact`,
      creator: user._id,
      lastUpdateUser: user._id,
      grant: 1,
      grantedUsers: [],
    });
    const artifactRevision = await Revision.prepareRevision(artifactPage, artifactBody, user, {
      contentType: 'artifact',
      artifactPreWrite: { ok: true, body: artifactBody },
    });
    await pushRevisionForTest(artifactPage, artifactRevision, user);

    // The legacy Markdown Revision predates stored meta, AST and renderer version.
    await Revision.collection.updateOne({ _id: new Types.ObjectId(legacy.revision._id) }, { $unset: { meta: 1, renderedAst: 1, rendererVersion: 1 } });
    for (const id of [legacy._id, String(artifactPage._id)]) {
      const page = await Page.findPageByIdAndGrantedUser(id, user);
      const revisionId = (page.revision as unknown as PopulatedRevision & { _id: Types.ObjectId })._id;
      const stored = await Revision.collection.findOne({ _id: revisionId });
      expect(stored).not.toBeNull();
      expect(stored).not.toHaveProperty('meta');
      expect((page.toObject().revision as PopulatedRevision).meta).toBeUndefined();

      const row = toPageViewRowSource(page);
      expect(row.revision?.meta).toBeUndefined();
      expect(row.renderSource?.meta).toBeUndefined();
      expect(row.revision?.body).toBe((page.revision as unknown as PopulatedRevision).body);

      const artifacts = await computePageViewArtifacts(
        async ({ storedMeta, storedAst, body, actor, storedRendererVersion, pageId }) =>
          computeRevisionRenderArtifactsAsync(crowi, storedMeta, storedAst, body, actor, storedRendererVersion, pageId),
        row,
        String(user._id),
      );
      const json = JSON.parse(JSON.stringify(toPageViewResponse({ kind: 'ok', row, relations, access: null, artifacts }, undefined, pickRenderedAstShape)));
      if (id === legacy._id) {
        // Rendered on the fly from the body: the heading is in the supplied meta and AST, nothing is written back.
        expect(artifacts?.meta?.toc?.[0]?.anchorId).toBe(firstHeadingId(artifacts?.renderedAst));
        expect(json.revision.meta.toc[0].text).toBe('Legacy Heading');
        expect(json.revision.renderedAst).toBeDefined();
      } else {
        expect(artifacts).toBeNull();
        expect(json.revision.contentType).toBe('artifact');
        expect(json.revision).not.toHaveProperty('meta');
        expect(json.revision).not.toHaveProperty('renderedAst');
        expect(json.revision.body).toBe(artifactBody);
      }
      expect(await Revision.collection.findOne({ _id: revisionId, meta: { $exists: true } })).toBeNull();

      // The mutation response carries the same Revision body and the same fields as the document mapper.
      const mutationJson = JSON.parse(JSON.stringify(toPageMutationResponse({ kind: 'ok', row: toPageMutationRowSource(page), relations })));
      expect(mutationJson).toEqual(JSON.parse(JSON.stringify(pageToResponse(Object.assign(page, relations) as unknown as EnrichedPage))));
      expect(mutationJson.revision.body).toBe(json.revision.body);
    }
  });
});

describe('toPageMutationRowSource — the default page JSON of the document mapper', () => {
  const relations = { likerCount: 3, seenUsersCount: 2, isLiked: true };
  const mutationJson = (page: Parameters<typeof toPageMutationRowSource>[0]) =>
    JSON.parse(JSON.stringify(toPageMutationResponse({ kind: 'ok', row: toPageMutationRowSource(page), relations })));
  const documentJson = (page: EnrichedPage) => JSON.parse(JSON.stringify(pageToResponse(page)));
  const enrich = (page: object) => Object.assign(page, relations) as unknown as EnrichedPage;

  it('is equal for a populated page, carries the revision body and no meta, AST or access', async () => {
    const { user, accessToken } = await createTestUser({ name: 'pmr', username: `pmr-${Date.now()}`, email: `pmr-${Date.now()}@example.test` });
    const created = await createPageViaApi(accessToken, `/user/${user.username}/pmr`, '# Head\n\ntext [[Link]]');
    const page = await crowi.model('Page').findPageByIdAndGrantedUser(created._id, user);
    const json = mutationJson(page);
    expect(json).toEqual(documentJson(enrich(page)));
    expect(json.revision.body).toContain('text');
    for (const key of ['meta', 'renderedAst', 'rendererVersion']) expect(json.revision).not.toHaveProperty(key);
    expect(json).not.toHaveProperty('access');
    expect(PageWithRevisionSchema.safeParse(json).success).toBe(true);
  });

  it('is equal when the creator is a deleted user, when the revision is gone and for a legacy page without dates', async () => {
    const { user, accessToken } = await createTestUser({ name: 'pmr2', username: `pmr2-${Date.now()}`, email: `pmr2-${Date.now()}@example.test` });
    const created = await createPageViaApi(accessToken, `/user/${user.username}/pmr2`, 'text');
    const Page = crowi.model('Page');
    const page = await Page.findPageByIdAndGrantedUser(created._id, user);
    (page.creator as unknown as { status: number }).status = 4;
    expect(mutationJson(page)).toEqual(documentJson(enrich(page)));
    expect(mutationJson(page).creator).toMatchObject({ deleted: true });

    const unpopulated = (await Page.findOne({ _id: created._id })) as NonNullable<Awaited<ReturnType<typeof Page.findOne>>>;
    expect(mutationJson(unpopulated)).toEqual(documentJson(enrich(unpopulated)));
    expect(mutationJson(unpopulated)).not.toHaveProperty('revision');

    // Dates missing from the stored row fall back to the epoch, as the document mapper does.
    const bare = (await Page.findOne({ _id: created._id })) as NonNullable<typeof unpopulated>;
    bare.set('createdAt', undefined);
    bare.set('updatedAt', undefined);
    expect(mutationJson(bare)).toEqual(documentJson(enrich(bare)));
    expect(mutationJson(bare).createdAt).toBe(new Date(0).toISOString());
  });
});

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Code, Html, Root } from 'mdast';
import type { CodeBlockRenderer, EmbedRenderer, PluginLogger, UrlInlineExpansionRule } from '@crowi/plugin-api';
import { crowi } from 'src/test/setup';
import type { PluginRenderCacheModel } from 'src/models/plugin-render-cache';
import { createMongoCacheStorage } from './cache';
import { createPipelineEsmDepsLoader, runPipeline } from './pipeline';
import { RendererRegistryImpl, createAuthContextStub, makeRendererScope } from './registry';
import { serializeMdast } from './serialize';
import { fakeMathRenderer, fakeMathUnifiedPlugin, FAKE_MATH_NODE_TYPE } from './__fixtures__/fake-math-embed';

const silentLogger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

// One loader for the whole test file so the ESM `require()` happens once.
const loadDeps = createPipelineEsmDepsLoader();

// The pipeline always prepends the bundled core 4 transforms on every
// run — runPipeline against a fresh empty registry is what we want to
// test for "core renderer behaviour". No `dispatch` is passed, so the
// plugin-dispatch transforms (embed-tags / url-inline-expand) are
// skipped entirely.
const runCore = async (body: string) => {
  const reg = new RendererRegistryImpl();
  return runPipeline(body, reg, { mode: 'save', log: silentLogger, actor: { kind: 'system' } }, loadDeps);
};

// Shared by the "ordinary Markdown link destinations" and "raw-space link
// recovery" describe blocks below — both assert against the single `link`
// node (if any) in the first paragraph.
const findLink = (tree: Root) => {
  const paragraph = tree.children[0] as unknown as { type: string; children: Array<{ type: string; url?: string; data?: unknown }> };
  return paragraph.children.find((c) => c.type === 'link') as { type: string; url?: string; data?: unknown } | undefined;
};

/** Every node `type` anywhere in the tree, in document order, via a plain recursive walk. */
function collectTypes(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const record = node as { type?: unknown; children?: unknown };
  if (typeof record.type === 'string') out.push(record.type);
  if (Array.isArray(record.children)) {
    for (const child of record.children) collectTypes(child, out);
  }
  return out;
}

describe('pipeline + core renderers', () => {
  describe('TOC (heading anchors via github-slugger)', () => {
    it('returns empty toc for empty body', async () => {
      const { metadata } = await runCore('');
      expect(metadata.toc).toEqual([]);
    });

    it('extracts ATX headings with levels and anchors', async () => {
      const md = ['# Title', '', '## Section A', '', '### Sub A1', '', '## Section B'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc).toEqual([
        { level: 1, text: 'Title', anchorId: 'title' },
        { level: 2, text: 'Section A', anchorId: 'section-a' },
        { level: 3, text: 'Sub A1', anchorId: 'sub-a1' },
        { level: 2, text: 'Section B', anchorId: 'section-b' },
      ]);
    });

    it('skips headings inside fenced code blocks', async () => {
      const md = ['# Real heading', '', '```ts', '// # not a heading', '```', '', '## After fence'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc.map((e) => e.text)).toEqual(['Real heading', 'After fence']);
    });

    it('handles tilde fences too', async () => {
      const md = ['# H1', '', '~~~', '# inside', '~~~', '', '## H2'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc.map((e) => e.text)).toEqual(['H1', 'H2']);
    });

    it('strips inline markup from heading labels but keeps anchor stable', async () => {
      const md = '## Use the `Crowi` **API**';
      const { metadata } = await runCore(md);
      expect(metadata.toc).toEqual([{ level: 2, text: 'Use the Crowi API', anchorId: 'use-the-crowi-api' }]);
    });

    it('disambiguates duplicate slugs with -1, -2', async () => {
      const md = ['## Notes', '## Notes', '## Notes'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc.map((e) => e.anchorId)).toEqual(['notes', 'notes-1', 'notes-2']);
    });

    it('ignores trailing hashes (closed ATX style)', async () => {
      const { metadata } = await runCore('## Heading ##');
      expect(metadata.toc).toEqual([{ level: 2, text: 'Heading', anchorId: 'heading' }]);
    });

    it('ignores fake headings (no space after hash)', async () => {
      const { metadata } = await runCore('#nottag');
      expect(metadata.toc).toEqual([]);
    });

    it('preserves CJK characters in slug', async () => {
      const { metadata } = await runCore('## 日本語の見出し');
      // github-slugger preserves Unicode letters in the slug.
      expect(metadata.toc[0].text).toBe('日本語の見出し');
      expect(metadata.toc[0].anchorId).toBe('日本語の見出し');
    });

    it('mixes CJK + ASCII', async () => {
      const { metadata } = await runCore('## Crowi の使い方');
      expect(metadata.toc[0].anchorId).toBe('crowi-の使い方');
    });

    it('keeps RAW inline HTML in the TOC label but slugs the anchor from the stripped text', async () => {
      // `mdast-util-to-string` defaults to `includeHtml: true`, so the raw
      // `<font …>` / `</font>` markup is present in the heading text. We keep
      // it RAW in `meta.toc[].text` (stored data is never mutated; the web
      // strips it at display) while the anchor id is slugged from the STRIPPED
      // text so the hash is clean and `id == href`.
      const { metadata } = await runCore('### <font color="1a73e8">Workspace の作成</font>');
      expect(metadata.toc).toEqual([{ level: 3, text: '<font color="1a73e8">Workspace の作成</font>', anchorId: 'workspace-の作成' }]);
    });

    it('keeps mixed HTML + plain text RAW in the label, anchor from stripped text', async () => {
      const { metadata } = await runCore('## Plain <b>bold</b> tail');
      expect(metadata.toc[0].text).toBe('Plain <b>bold</b> tail');
      expect(metadata.toc[0].anchorId).toBe('plain-bold-tail');
    });

    it('drops an HTML-only heading from the TOC (no visible label remains)', async () => {
      // `### <br>` strips to an empty label; there is no visible text to put in
      // the TOC, so the entry is dropped entirely (the body heading still gets
      // a non-empty id slugged from the raw text — see the hProperties test).
      const { metadata } = await runCore('### <br>');
      expect(metadata.toc).toEqual([]);
    });

    it('keeps surrounding headings while dropping the HTML-only one', async () => {
      const md = ['# Real', '', '### <br>', '', '## Tail'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc.map((e) => e.text)).toEqual(['Real', 'Tail']);
    });

    it('gives a symbol/emoji-only heading a non-empty synthetic anchorId', async () => {
      // `## 🎉` has no slug-able characters, so github-slugger returns ''. The
      // TOC entry must still carry a NON-EMPTY anchorId (an empty one renders
      // `href="#"` → broken jump); it falls back to a synthetic `section` slug.
      const { metadata } = await runCore('## 🎉');
      expect(metadata.toc).toHaveLength(1);
      expect(metadata.toc[0].anchorId).toBe('section');
      expect(metadata.toc[0].anchorId.length).toBeGreaterThan(0);
    });

    it('dedups multiple symbol-only headings via the synthetic slug', async () => {
      const { metadata } = await runCore(['## 🎉', '', '## ✨'].join('\n'));
      expect(metadata.toc.map((e) => e.anchorId)).toEqual(['section', 'section-1']);
    });
  });

  describe('wikilinks', () => {
    it('extracts and links absolute paths', async () => {
      const md = 'See [[/foo/bar]] for details.';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks).toEqual([{ raw: '/foo/bar', target: '/foo/bar' }]);
    });

    it('parses pipe-aliased display text', async () => {
      const md = 'Check [[/setup|Setup Guide]] please.';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks).toEqual([{ raw: '/setup|Setup Guide', target: '/setup', displayText: 'Setup Guide' }]);
    });

    it('keeps section anchors in target', async () => {
      const md = 'Jump to [[/page#section-a]] now.';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks).toEqual([{ raw: '/page#section-a', target: '/page#section-a' }]);
    });

    it('treats non-absolute targets as broken', async () => {
      const md = 'Bare [[Page]] reference.';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks).toEqual([{ raw: 'Page', target: 'Page' }]);
    });

    it('does not extract from fenced code blocks', async () => {
      const md = ['Before [[/keep]]', '', '```', '[[/skip]]', '```', '', 'After [[/also-keep]]'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks.map((w) => w.target)).toEqual(['/keep', '/also-keep']);
    });

    it('does not extract from inline code', async () => {
      const md = 'Live `[[/skip]]` skipped, [[/kept]] kept.';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks.map((w) => w.target)).toEqual(['/kept']);
    });

    it('extracts inside headings, blockquotes, and list items', async () => {
      const md = ['## Heading [[/h]]', '', '> Quote [[/q]]', '', '- Item [[/i]]'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks.map((w) => w.target).sort()).toEqual(['/h', '/i', '/q']);
    });

    it('extracts multiple wikilinks in one paragraph', async () => {
      const md = 'See [[/a]] and [[/b]] and [[Page|Display]].';
      const { metadata } = await runCore(md);
      expect(metadata.wikiLinks).toHaveLength(3);
    });
  });

  describe('relative links', () => {
    const DAY = '日';
    const links = (tree: Root) => {
      const paragraph = tree.children[0] as unknown as {
        children: Array<{ type: string; url?: string; data?: { hProperties?: { className?: string } }; children?: Array<{ value?: string }> }>;
      };
      return paragraph.children.filter((c) => c.type === 'link').map((c) => [c.url, c.children?.[0]?.value, c.data?.hProperties?.className]);
    };

    it('renders explicit relative wikilinks as ordinary links and leaves a bare name broken', async () => {
      const { tree, metadata } = await runCore('[[./b]] [[../b|D]] [[./b#s]] [[./my page]] [[b]]');
      expect(links(tree)).toEqual([
        ['./b', './b', undefined],
        ['../b', 'D', undefined],
        ['./b#s', './b#s', undefined],
        ['./my+page', './my page', undefined],
        ['#', 'b', 'wikilink-broken'],
      ]);
      expect(metadata.wikiLinks.map((w) => w.target)).toEqual(['./b', '../b', './b#s', './my page', 'b']);
    });

    it('accepts a wikilink whose encoded URL is longer than 256 characters', async () => {
      const { tree } = await runCore(`[[./${DAY.repeat(29)}]]`);
      const url = `./${'%E6%97%A5'.repeat(29)}`;
      expect(url).toHaveLength(263);
      expect(findLink(tree)).toMatchObject({ url });
      expect(findLink(tree)?.data).toEqual({});
    });

    it('collects the path part of relative links as written', async () => {
      const md = '[x](sibling) [x](b "t") [x](<my page>) [x](50%-off) [[./c]] [x](g?tab=1#s) [[./h#s]] [x](sibling)';
      const { metadata } = await runCore(md);
      expect(metadata.relativeLinks).toEqual(['sibling', 'b', 'my page', '50%-off', './c', 'g', './h']);
    });

    it('collects nothing from code, bare wikilinks, images, or absolute, external and anchor links', async () => {
      const md = ['`[x](e)` `[[./f]]` [[d]] ![a](img) [x](/abs) [x](https://example.com) [x](#h) [x](?q) [x](%FF)', '', '```', '[x](e)', '[[./f]]', '```'].join(
        '\n',
      );
      const { metadata } = await runCore(md);
      expect(metadata.relativeLinks).toEqual([]);
    });

    it('limits the path part to 256 decoded characters', async () => {
      const collected = async (body: string) => (await runCore(body)).metadata.relativeLinks;
      // `./` counts toward the limit.
      expect(await collected(`[x](./${DAY.repeat(254)})`)).toEqual([`./${DAY.repeat(254)}`]);
      expect(await collected(`[[./${DAY.repeat(254)}]]`)).toHaveLength(1);
      expect(await collected(`[x](./${DAY.repeat(255)})`)).toEqual([]);
      expect(await collected(`[[./${DAY.repeat(29)}]] [x](./${DAY.repeat(29)})`)).toHaveLength(2);
      expect(await collected(`[x](./${'%E6%97%A5'.repeat(254)})`)).toHaveLength(1);
    });

    it('keeps rendering when a wikilink target cannot be encoded', async () => {
      const { tree, metadata } = await runCore('[[./a\uD800]] [[./b]] [x](c)');
      expect(links(tree)).toEqual([
        ['#', './a\uD800', 'wikilink-broken'],
        ['./b', './b', undefined],
        ['c', 'x', undefined],
      ]);
      expect(metadata.relativeLinks).toEqual(['./b', 'c']);
    });
  });

  describe('ordinary Markdown link destinations (%20 / + / <...>) — feature-page-link-space-paths Phase 1', () => {
    // `processor.parse(body)` (pipeline.ts:320) is the only step that turns
    // Markdown link syntax into an mdast `link` node for these 3 forms —
    // none of the core transforms in `buildCorePlugins` (headings/
    // raw-space-links/image-attrs/wikilinks/mentions/code-blocks/
    // syntax-highlight) touch an ordinary link's `url`. These tests pin
    // down remark-parse's own (CommonMark-standard) behaviour so the
    // renderer's "no space resolution happens here" claim can't silently
    // regress on a future remark-parse bump. Real-space resolution for `+`
    // happens later, outside the renderer, in the web's route-boundary
    // decode (`decodePagePathFromUrl` — see page-path.test.ts). The 4th
    // form this block used to pin — a RAW-space destination staying
    // literal text — is now Phase 2's `raw-space-links.ts` transform's
    // job to change; see the "raw-space link recovery" describe block
    // below for its (now positive) coverage.

    it('keeps a literal "+" destination as-is — the renderer does not resolve it to a space', async () => {
      const { tree } = await runCore('[label](/a+b)');
      expect(findLink(tree)).toMatchObject({ type: 'link', url: '/a+b' });
    });

    it('parses an angle-bracket destination with a real space', async () => {
      const { tree } = await runCore('[label](</a b>)');
      expect(findLink(tree)).toMatchObject({ type: 'link', url: '/a b' });
    });

    it('parses a %20-encoded destination as-is (no decode at parse time)', async () => {
      const { tree } = await runCore('[label](/a%20b)');
      expect(findLink(tree)).toMatchObject({ type: 'link', url: '/a%20b' });
    });
  });

  describe('raw-space link recovery — feature-page-link-space-paths Phase 2 (intentional CommonMark deviation)', () => {
    // `remarkParse` rejects a raw-space destination for the exact CommonMark
    // reason pinned above (the previous describe block), so it stays literal
    // `text` straight out of `processor.parse`. The new `raw-space-links.ts`
    // core transform (`buildCorePlugins`) is a post-parse mdast rewrite —
    // like `remarkWikiLinks` — that turns that literal text back into a
    // clickable internal `link` node. This is a deliberate, narrow deviation
    // from CommonMark, not a parser fix; see the spec's "設計の主な判断"/
    // Phase 2 for the full rationale (image/escape disambiguation). Backlink
    // extraction reads `metadata.rawSpaceLinks` (feature-backlink-raw-space-
    // metadata), NOT an AST marker — see the "combined run" / metadata
    // assertions below.

    it('recovers a raw-space absolute-path destination into an internal link node, with no AST marker stamped', async () => {
      const { tree, metadata } = await runCore('[label](/absolute path with spaces)');
      const link = findLink(tree);
      expect(link).toMatchObject({ type: 'link', url: '/absolute path with spaces' });
      // feature-backlink-raw-space-metadata: no `data.rawSpaceRecovered`
      // marker anymore — the destination instead goes onto the metadata
      // channel below (mirrors `remarkWikiLinks`'s `metadata.wikiLinks`).
      expect((link as { data?: unknown }).data).toBeUndefined();
      expect(metadata.rawSpaceLinks).toEqual(['/absolute path with spaces']);
    });

    it('does not push anything onto metadata.rawSpaceLinks when nothing is recovered', async () => {
      const { metadata } = await runCore('plain text, no raw-space links here.');
      expect(metadata.rawSpaceLinks).toEqual([]);
    });

    it('does NOT recover image syntax — `![alt](/a b)` stays literal text', async () => {
      // Image destination-without-angle-brackets fails to parse for the
      // exact same CommonMark reason as a link (raw unescaped space), so
      // `![alt](/a b)` is ALSO literal text (not an `image` mdast node) —
      // the grammar's `!`-precedes-`[` guard keeps this text unrecovered
      // rather than mistakenly turning an intended image into a link.
      const { tree } = await runCore('![alt](/a b)');
      const paragraph = tree.children[0] as unknown as { type: string; children: Array<{ type: string; value?: string }> };
      expect(paragraph.children.some((c) => c.type === 'link' || c.type === 'image')).toBe(false);
      expect(paragraph.children[0]).toMatchObject({ type: 'text', value: '![alt](/a b)' });
    });

    it('does NOT recover an escaped `\\[label\\](/a b)` — stays literal text', async () => {
      // remark-parse de-escapes `\[`/`\]` at parse time, so the merged
      // text node's `.value` is byte-identical to the unescaped input
      // (`'[label](/a b)'`) — recovery is suppressed by re-matching the
      // RAW body slice (via the text node's `position`), not `.value`,
      // and checking whether a literal `\` directly precedes the match.
      // This heuristic only catches a DIRECT leading escape; it does not
      // resolve double-escaping (`\\[label\\]`) or other compound
      // CommonMark escape interactions (see spec's "やらないこと").
      const { tree } = await runCore('\\[label\\](/a b)');
      const paragraph = tree.children[0] as unknown as { type: string; children: Array<{ type: string; value?: string }> };
      expect(paragraph.children.some((c) => c.type === 'link')).toBe(false);
      expect(paragraph.children[0]).toMatchObject({ type: 'text', value: '[label](/a b)' });
    });

    it('does not recover a raw-space token inside a fenced code block or inline code', async () => {
      // Same walker guard as `remarkWikiLinks` — never descends into
      // `code`/`inlineCode` — so these tokens never become `link` nodes
      // nor contribute a `metadata.rawSpaceLinks` entry for
      // `Backlink.createBySavedPage` to pick up (see `backlink.test.ts`'s
      // matching negative test).
      const md = ['Before para', '', '```', '[x](/a b)', '```', '', 'Inline `[y](/c d)` skipped.'].join('\n');
      const { tree, metadata } = await runCore(md);
      const hasLink = (node: unknown): boolean => {
        if (!node || typeof node !== 'object') return false;
        const n = node as { type?: string; children?: unknown[] };
        if (n.type === 'link') return true;
        return Array.isArray(n.children) ? n.children.some(hasLink) : false;
      };
      expect(hasLink(tree)).toBe(false);
      expect(metadata.rawSpaceLinks).toEqual([]);
    });

    it('does not recover a raw-space fragment nested inside an existing link label — outer link structure stays intact', async () => {
      // CommonMark disallows nested links, so `[x](/a b)` survives as
      // literal text *inside* the outer link's label. Without the
      // walker's `link`/`linkReference`-descendant guard, this transform
      // would recover the inner fragment into a `link` nested inside a
      // `link` — structurally invalid mdast.
      const { tree } = await runCore('[outer [x](/a b)](/dest)');
      const paragraph = tree.children[0] as unknown as {
        type: string;
        children: Array<{ type: string; url?: string; children?: Array<{ type: string; value?: string }> }>;
      };
      expect(paragraph.children).toHaveLength(1);
      const outer = paragraph.children[0];
      expect(outer).toMatchObject({ type: 'link', url: '/dest' });
      expect(outer.children).toHaveLength(1);
      expect(outer.children?.[0]).toMatchObject({ type: 'text', value: 'outer [x](/a b)' });
    });
  });

  describe('mentions', () => {
    it('extracts standalone @username', async () => {
      const md = 'Hi @alice and @bob_dev-1.';
      const { metadata } = await runCore(md);
      expect(metadata.mentions).toEqual([{ username: 'alice' }, { username: 'bob_dev-1' }]);
    });

    it('does not match @ inside email addresses', async () => {
      const md = 'Email me at me@example.com please.';
      const { metadata } = await runCore(md);
      expect(metadata.mentions).toEqual([]);
    });

    it('does not extract mentions inside code blocks', async () => {
      const md = ['```', '@skipped', '```', '', '`@inline-skip` and @kept'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.mentions).toEqual([{ username: 'kept' }]);
    });

    it('does not double-link inside an existing link', async () => {
      const md = '[See @inside](https://example.com)';
      const { metadata } = await runCore(md);
      expect(metadata.mentions).toEqual([]);
    });

    it('matches at start of string', async () => {
      const md = '@firstword leads.';
      const { metadata } = await runCore(md);
      expect(metadata.mentions).toEqual([{ username: 'firstword' }]);
    });

    it('matches inside headings, blockquotes, list items', async () => {
      const md = ['## Hi @h', '', '> Quote @q', '', '- Item @i'].join('\n');
      const { metadata } = await runCore(md);
      const usernames = metadata.mentions.map((m) => m.username).sort();
      expect(usernames).toEqual(['h', 'i', 'q']);
    });
  });

  describe('codeBlockLanguages', () => {
    it('aggregates fence languages, unique and sorted', async () => {
      const md = ['```ts', 'a', '```', '', '```ts', 'b', '```', '', '```python', 'c', '```'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.codeBlockLanguages).toEqual(['python', 'ts']);
    });

    it('ignores fences without a language tag', async () => {
      const md = ['```', 'no lang', '```', '', '```rust', 'k', '```'].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.codeBlockLanguages).toEqual(['rust']);
    });

    it('returns empty array when there are no fences', async () => {
      const { metadata } = await runCore('plain text only');
      expect(metadata.codeBlockLanguages).toEqual([]);
    });
  });

  describe('combined run', () => {
    it('populates all 5 metadata fields in one parse', async () => {
      const md = [
        '# Welcome',
        '',
        '## Setup',
        '',
        'See [[/install]], [a raw space link](/raw space doc), and ping @alice.',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n');
      const { metadata } = await runCore(md);
      expect(metadata.toc.map((e) => e.text)).toEqual(['Welcome', 'Setup']);
      expect(metadata.wikiLinks.map((w) => w.target)).toEqual(['/install']);
      expect(metadata.mentions.map((m) => m.username)).toEqual(['alice']);
      expect(metadata.codeBlockLanguages).toEqual(['ts']);
      expect(metadata.rawSpaceLinks).toEqual(['/raw space doc']);
    });
  });

  describe('renderedAst (transformed mdast persistence — Phase 3)', () => {
    it('returns a JSON-serialisable tree with no `position` fields', async () => {
      const md = '# Title\n\nbody.';
      const { tree } = await runCore(md);
      const serialised = serializeMdast(tree);
      // Must round-trip through JSON without throwing.
      const json = JSON.stringify(serialised);
      const parsed = JSON.parse(json) as { type: string; children: unknown[] };
      expect(parsed.type).toBe('root');
      // Strip leaves no `position` anywhere.
      expect(json.includes('"position"')).toBe(false);
    });

    it('preserves heading anchor ids on `data.hProperties.id`', async () => {
      const md = '## Section A\n\n## Section B';
      const { tree } = await runCore(md);
      const ids = tree.children
        .filter((c): c is { type: 'heading'; data?: { hProperties?: { id?: string } } } & typeof c => c.type === 'heading')
        .map((h) => h.data?.hProperties?.id);
      expect(ids).toEqual(['section-a', 'section-b']);
    });

    it('stamps a non-empty id even on an HTML-only heading dropped from the TOC', async () => {
      // `### <br>` is dropped from the TOC (no visible label) but the body
      // heading must still carry a non-empty id (slugged from the raw text),
      // so it is never given an empty anchor.
      const { tree } = await runCore('### <br>');
      const heading = tree.children.find((c): c is { type: 'heading'; data?: { hProperties?: { id?: string } } } & typeof c => c.type === 'heading');
      expect(heading?.data?.hProperties?.id).toBeTruthy();
    });

    it('slugs the heading id from the stripped text (clean hash, id == href)', async () => {
      const { tree, metadata } = await runCore('### <font color="1a73e8">Workspace</font>');
      const heading = tree.children.find((c): c is { type: 'heading'; data?: { hProperties?: { id?: string } } } & typeof c => c.type === 'heading');
      // Body heading id and the TOC anchorId are both the stripped slug.
      expect(heading?.data?.hProperties?.id).toBe('workspace');
      expect(metadata.toc[0].anchorId).toBe('workspace');
    });

    it('stamps the SAME non-empty id on a symbol-only heading and its TOC entry', async () => {
      // `## 🎉` slugs to '' → synthetic `section`. The body heading id and the
      // TOC anchorId must be identical and non-empty so the in-page jump works.
      const { tree, metadata } = await runCore('## 🎉');
      const heading = tree.children.find((c): c is { type: 'heading'; data?: { hProperties?: { id?: string } } } & typeof c => c.type === 'heading');
      expect(heading?.data?.hProperties?.id).toBe('section');
      expect(heading?.data?.hProperties?.id).toBe(metadata.toc[0].anchorId);
    });

    it('preserves wikilink-broken / mention className stamps after serialise', async () => {
      const md = 'See [[Bare]] and ping @alice.';
      const { tree } = await runCore(md);
      const out = serializeMdast(tree) as { children: Array<{ children: Array<{ type: string; data?: { hProperties?: { className?: string } } }> }> };
      const para = out.children[0];
      const classes = para.children.filter((c) => c.type === 'link').map((c) => c.data?.hProperties?.className);
      expect(classes).toContain('wikilink-broken');
      expect(classes).toContain('mention');
    });

    it('replaces a known-language fence with an `html` node carrying shiki output', async () => {
      const md = ['```ts', 'const x: number = 1;', '```'].join('\n');
      const { tree } = await runCore(md);
      const top = tree.children[0];
      expect(top.type).toBe('html');
      const html = (top as Html).value;
      // shiki always emits a top-level `<pre class="shiki ...">`. With
      // dual-theme output the `<pre>` carries `--shiki-light-bg` /
      // `--shiki-dark-bg` CSS variables instead of a single bg colour.
      expect(html).toContain('<pre');
      expect(html).toContain('shiki');
    });

    it('keeps unknown-language fences as `code` nodes (web-side fallback)', async () => {
      const md = ['```brainfuck', '+++[->+<]', '```'].join('\n');
      const { tree } = await runCore(md);
      const top = tree.children[0];
      expect(top.type).toBe('code');
      expect((top as Code).lang).toBe('brainfuck');
    });

    it('keeps fences without a language as `code` nodes', async () => {
      const md = ['```', 'plain', '```'].join('\n');
      const { tree } = await runCore(md);
      expect(tree.children[0].type).toBe('code');
    });

    it('highlights PHP fences (bundled lang)', async () => {
      const md = ['```php', '<?php declare(strict_types = 1);', 'namespace PHPStan;', '```'].join('\n');
      const { tree } = await runCore(md);
      const top = tree.children[0];
      expect(top.type).toBe('html');
      const html = (top as Html).value;
      expect(html).toContain('<pre');
      expect(html).toContain('shiki');
      // Dual-theme (`defaultColor: false`) emits per-token spans carrying
      // `--shiki-light` / `--shiki-dark` CSS variables instead of a single
      // `color:` declaration — proof that the highlighter actually
      // tokenised the body (otherwise it'd just escape the raw text).
      expect(html).toMatch(/<span[^>]*style="[^"]*--shiki-light:/);
      expect(html).toMatch(/<span[^>]*style="[^"]*--shiki-dark:/);
      expect(html).toContain('PHPStan');
    });
  });

  describe('single-newline → `<br>` (Crowi default via remark-breaks)', () => {
    // The breaks transform was previously gated behind the
    // `@crowi/plugin-renderer-crowi-legacy` plugin but is now baked
    // into the core pipeline because GFM (GitHub / GitLab / Slack /
    // everywhere) treats single newlines as hard breaks. These tests
    // pin the default behaviour so future refactors don't silently
    // regress to CommonMark soft-break semantics.
    it('inserts a `break` node between two lines separated by a single newline', async () => {
      const { tree } = await runCore('line1\nline2');
      const paragraph = tree.children[0] as { type: string; children: Array<{ type: string }> };
      expect(paragraph.type).toBe('paragraph');
      expect(paragraph.children.find((c) => c.type === 'break')).toMatchObject({ type: 'break' });
    });

    it('does NOT collapse blank-line paragraph breaks into a `break` node', async () => {
      // `\n\n` is the spec's paragraph delimiter — remark-breaks only
      // touches single-newline soft breaks, so the two paragraphs
      // remain separate and neither contains a break node.
      const { tree } = await runCore('para1\n\npara2');
      expect(tree.children).toHaveLength(2);
      for (const child of tree.children) {
        expect(child.type).toBe('paragraph');
        const para = child as { children: Array<{ type: string }> };
        expect(para.children.find((c) => c.type === 'break')).toBeUndefined();
      }
    });

    it('leaves newlines inside fenced code blocks untouched', async () => {
      // Fenced code is a `code` leaf node — remark-breaks walks
      // paragraph children only, so the original `a\nb` body survives
      // verbatim and shiki can still highlight it.
      const md = ['```', 'a', 'b', '```'].join('\n');
      const { tree } = await runCore(md);
      expect(tree.children).toHaveLength(1);
      expect(tree.children[0].type).toBe('code');
    });

    it('heading slugs are computed BEFORE breaks (anchor parity with GFM-only build)', async () => {
      // The pipeline orders `core 4 → remark-breaks → registry`. If
      // remark-breaks ever moved ahead of headings, `break` nodes
      // injected into the heading children would change what
      // `mdastToString` reports — and therefore the slug. This test
      // pins the order via the anchor.
      const { metadata } = await runCore('# Hello World\n\nbody');
      expect(metadata.toc).toHaveLength(1);
      expect(metadata.toc[0].anchorId).toBe('hello-world');
    });
  });

  describe('emoji (core, post-remarkBreaks transform — feature-renderer-plugin-boundary Phase 3)', () => {
    // Emoji moved from a registry-registered `@crowi/plugin-renderer-
    // emoji` plugin to a hard-coded `pipeline.ts` transform. These
    // cases re-home the one thing worth proving at the `runPipeline`
    // level rather than in isolation (`core/emoji.test.ts` covers the
    // transform itself): it applies with ZERO registry registration,
    // and it runs BEFORE any external registry transform sees the
    // tree — same relative position `remarkBreaks` occupied when emoji
    // was still plugin-registered.
    it('substitutes `:smile:` with no plugin/registry registration at all — `runCore` uses a fresh, empty registry', async () => {
      const { tree } = await runCore('Hi :smile:!');
      const paragraph = tree.children[0] as { children: Array<{ type: string; value?: string }> };
      const text = paragraph.children.map((c) => c.value ?? '').join('');
      expect(text).toContain('😄');
    });

    it('runs BEFORE external registry transforms — a registry-registered transform observes already-substituted text', async () => {
      const reg = new RendererRegistryImpl();
      let observedText: string | undefined;
      reg.addUnifiedPlugin(
        () => (tree: Root) => {
          const paragraph = tree.children[0] as { children: Array<{ type: string; value?: string }> };
          observedText = paragraph.children.map((c) => c.value ?? '').join('');
        },
        'test-plugin',
        silentLogger,
        { phase: 'transform' },
      );
      await runPipeline('Hi :smile:!', reg, { mode: 'save', log: silentLogger, actor: { kind: 'system' } }, loadDeps);
      expect(observedText).toContain('😄');
      expect(observedText).not.toContain(':smile:');
    });
  });

  describe('on-the-fly fallback (renderedAst recompute for legacy revisions)', () => {
    it('produces an equivalent AST when the same body is re-run', async () => {
      // The fallback path runs the pipeline against the body when no
      // stored AST exists; same input must yield byte-identical JSON
      // (shiki output is deterministic for the same theme + lang).
      const md = '# Hello\n\n[[/wiki]] @alice\n\n```ts\nx\n```';
      const a = serializeMdast((await runCore(md)).tree) as Record<string, unknown>;
      const b = serializeMdast((await runCore(md)).tree) as Record<string, unknown>;
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    });

    it('produces an empty Root for empty body (legacy revision with no body)', async () => {
      const tree: Root = (await runCore('')).tree;
      expect(tree).toEqual({ type: 'root', children: [] });
      expect(serializeMdast(tree)).toEqual({ type: 'root', children: [] });
    });
  });
});

describe('RendererRegistryImpl registrations (Phase 6: addCodeBlockRenderer is live)', () => {
  it('persists code-block-renderer registrations without warn', () => {
    const warn = jest.fn();
    const log: PluginLogger = { debug: () => undefined, info: () => undefined, warn, error: () => undefined };
    const reg = new RendererRegistryImpl();
    const scope = makeRendererScope(reg, '@crowi/plugin-test', log);
    const renderer = { cacheVersion: 1, render: () => ({ html: '<x/>' }) };
    scope.addCodeBlockRenderer('mermaid', renderer);
    expect(warn).not.toHaveBeenCalled();
    expect(reg.getCodeBlockRenderer('mermaid')?.renderer).toBe(renderer);
    expect(reg.getCodeBlockRenderer('mermaid')?.plugin).toBe('@crowi/plugin-test');
    expect(reg.hasCodeBlockRenderers()).toBe(true);
  });

  it('addCodeBlockRenderer collision is last-wins + boot warn', () => {
    const warn = jest.fn();
    const log: PluginLogger = { debug: () => undefined, info: () => undefined, warn, error: () => undefined };
    const reg = new RendererRegistryImpl();
    const scopeA = makeRendererScope(reg, '@crowi/plugin-a', log);
    const scopeB = makeRendererScope(reg, '@crowi/plugin-b', log);
    const rendererA = { cacheVersion: 1, render: () => ({ html: 'A' }) };
    const rendererB = { cacheVersion: 1, render: () => ({ html: 'B' }) };
    scopeA.addCodeBlockRenderer('plantuml', rendererA);
    scopeB.addCodeBlockRenderer('plantuml', rendererB);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/code-block-renderer collision on 'plantuml'/);
    expect(reg.getCodeBlockRenderer('plantuml')?.plugin).toBe('@crowi/plugin-b');
    expect(reg.getCodeBlockRenderer('plantuml')?.renderer).toBe(rendererB);
  });

  it('persists addEmbedTag and addUrlInlineExpander registrations (Phase 4)', () => {
    const warn = jest.fn();
    const log: PluginLogger = { debug: () => undefined, info: () => undefined, warn, error: () => undefined };
    const reg = new RendererRegistryImpl();
    const scope = makeRendererScope(reg, '@crowi/plugin-test', log);

    const embedRenderer = { cacheVersion: 1, render: () => ({ html: '<x/>' }) };
    scope.addEmbedTag('youtube', embedRenderer);
    expect(warn).not.toHaveBeenCalled();
    expect(reg.getEmbedTag('youtube')?.renderer).toBe(embedRenderer);
    expect(reg.getEmbedTag('youtube')?.plugin).toBe('@crowi/plugin-test');

    const rule = { cacheVersion: 1, match: /x/, expand: () => ({ kind: 'unchanged' as const }) };
    scope.addUrlInlineExpander(rule);
    const list = reg.getUrlInlineExpanders();
    expect(list).toHaveLength(1);
    expect(list[0].rule).toBe(rule);
    expect(list[0].plugin).toBe('@crowi/plugin-test');
  });

  it('addEmbedTag collision is last-wins + boot warn', () => {
    const warn = jest.fn();
    const log: PluginLogger = { debug: () => undefined, info: () => undefined, warn, error: () => undefined };
    const reg = new RendererRegistryImpl();
    const scopeA = makeRendererScope(reg, '@crowi/plugin-a', log);
    const scopeB = makeRendererScope(reg, '@crowi/plugin-b', log);
    const rendererA = { cacheVersion: 1, render: () => ({ html: 'A' }) };
    const rendererB = { cacheVersion: 1, render: () => ({ html: 'B' }) };
    scopeA.addEmbedTag('shared', rendererA);
    scopeB.addEmbedTag('shared', rendererB);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/collision on 'shared'/);
    expect(reg.getEmbedTag('shared')?.plugin).toBe('@crowi/plugin-b');
    expect(reg.getEmbedTag('shared')?.renderer).toBe(rendererB);
  });

  it('discards non-transform unified-plugin phases and warns', () => {
    const warn = jest.fn();
    const log: PluginLogger = { debug: () => undefined, info: () => undefined, warn, error: () => undefined };
    const reg = new RendererRegistryImpl();
    const scope = makeRendererScope(reg, '@crowi/plugin-test', log);
    scope.addUnifiedPlugin(() => () => undefined, { phase: 'pre' });
    scope.addUnifiedPlugin(() => () => undefined, { phase: 'post' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(reg.getTransformPlugins()).toHaveLength(0);
  });
});

describe('AuthContext stub (Phase 4 — Phase 7 implements)', () => {
  it('config() throws because Phase 4 only ships the interface', () => {
    const auth = createAuthContextStub();
    expect(() => auth.config({} as never)).toThrow(/AuthContext not yet implemented — Phase 7/);
  });
});

/**
 * feature-plugin-renderer-mermaid spec §7 item 3 — `runPipeline`'s
 * dispatch branching. `dispatch.pageId` truthy keeps the existing full
 * 3-stage pipeline (already exercised by `code-block-dispatch.test.ts` /
 * `embed-tags.test.ts` / `url-inline-expand.test.ts`); this describe
 * block focuses on the two OTHER branches: `dispatch` present but
 * `pageId` falsy (the editor preview call), and `dispatch` omitted
 * entirely.
 */
describe('runPipeline dispatch branching (page-bound vs page-less vs no-dispatch)', () => {
  const PLUGIN = '@crowi/plugin-fixture-pipeline-dispatch';

  beforeEach(async () => {
    const PluginRenderCache = crowi.model('PluginRenderCache') as unknown as PluginRenderCacheModel;
    await PluginRenderCache.deleteMany({}).exec();
  });

  it('dispatch present but pageId null (preview): only previewPolicy:"server-render" code fences dispatch — embed tags / bare URLs / default-policy fences all stay untouched with zero I/O', async () => {
    const embedRenderSpy = jest.fn();
    const embedRenderer: EmbedRenderer = {
      cacheVersion: 1,
      render: () => {
        embedRenderSpy();
        return { html: '<div>embed should never appear</div>' };
      },
    };
    const urlExpandSpy = jest.fn();
    const urlRule: UrlInlineExpansionRule = {
      cacheVersion: 1,
      match: /example\.com/,
      expand: () => {
        urlExpandSpy();
        return { kind: 'replaced', html: '<div>url should never appear</div>' };
      },
    };
    const serverRenderSpy = jest.fn();
    const serverRenderRenderer: CodeBlockRenderer = {
      cacheVersion: 1,
      previewPolicy: 'server-render',
      render: (info) => {
        serverRenderSpy(info);
        return { html: `<div data-lang="${info.lang}">${info.source}</div>` };
      },
    };
    const defaultPolicySpy = jest.fn();
    const defaultPolicyRenderer: CodeBlockRenderer = {
      cacheVersion: 1,
      render: () => {
        defaultPolicySpy();
        return { html: '<div>plantuml-like should never appear</div>' };
      },
    };

    const reg = new RendererRegistryImpl();
    const scope = makeRendererScope(reg, PLUGIN, silentLogger);
    scope.addEmbedTag('previewfixture', embedRenderer);
    scope.addUrlInlineExpander(urlRule);
    scope.addCodeBlockRenderer('preview-server-render-pipeline-fixture', serverRenderRenderer);
    scope.addCodeBlockRenderer('preview-default-policy-pipeline-fixture', defaultPolicyRenderer);

    const md = [
      '@[previewfixture](x)',
      '',
      'https://example.com',
      '',
      '```preview-server-render-pipeline-fixture',
      'A -> B',
      '```',
      '',
      '```preview-default-policy-pipeline-fixture',
      '@startuml',
      '```',
    ].join('\n');

    const storage = createMongoCacheStorage(crowi);
    const ctx = { mode: 'view' as const, log: silentLogger, actor: { kind: 'system' as const } };
    const { tree } = await runPipeline(md, reg, ctx, loadDeps, { cache: storage, pageId: null });

    // embed tag + bare URL: no I/O, source stays untouched (still `@` +
    // link, or a bare autolink — never the embed's `html` replacement).
    expect(embedRenderSpy).not.toHaveBeenCalled();
    expect(urlExpandSpy).not.toHaveBeenCalled();
    const serialised = JSON.stringify(serializeMdast(tree));
    expect(serialised).not.toContain('embed should never appear');
    expect(serialised).not.toContain('url should never appear');

    // previewPolicy:'server-render' fence: dispatched — read the raw
    // (unescaped) node value directly rather than substring-matching the
    // JSON-stringified (and therefore quote-escaped) form.
    expect(serverRenderSpy).toHaveBeenCalledTimes(1);
    const serverRenderNode = tree.children[2] as unknown as { type: string; value: string };
    expect(serverRenderNode.type).toBe('html');
    expect(serverRenderNode.value).toContain('data-lang="preview-server-render-pipeline-fixture"');

    // default-policy fence (PlantUML-shaped): left as a bare code node, no I/O.
    expect(defaultPolicySpy).not.toHaveBeenCalled();
    expect(serialised).not.toContain('plantuml-like should never appear');
    const defaultPolicyNode = tree.children[3] as unknown as { type: string; lang?: string };
    expect(defaultPolicyNode.type).toBe('code');
    expect(defaultPolicyNode.lang).toBe('preview-default-policy-pipeline-fixture');

    // No PluginRenderCache row was written by the preview run.
    const PluginRenderCache = crowi.model('PluginRenderCache') as unknown as PluginRenderCacheModel;
    expect(await PluginRenderCache.countDocuments({}).exec()).toBe(0);
  });

  it('dispatch present with pageId as an empty string (also falsy): same page-less branch as pageId: null', async () => {
    const serverRenderSpy = jest.fn();
    const serverRenderRenderer: CodeBlockRenderer = {
      cacheVersion: 1,
      previewPolicy: 'server-render',
      render: (info) => {
        serverRenderSpy(info);
        return { html: `<div data-lang="${info.lang}">${info.source}</div>` };
      },
    };
    const reg = new RendererRegistryImpl();
    makeRendererScope(reg, PLUGIN, silentLogger).addCodeBlockRenderer('preview-server-render-pipeline-fixture-2', serverRenderRenderer);

    const md = ['```preview-server-render-pipeline-fixture-2', 'A -> B', '```'].join('\n');
    const storage = createMongoCacheStorage(crowi);
    const ctx = { mode: 'view' as const, log: silentLogger, actor: { kind: 'system' as const } };
    // The branch condition (`pipeline.ts`) is a truthy check on
    // `dispatch.pageId`, not `!== null` — an empty string is a distinct
    // falsy value worth covering on its own, even though no real call
    // site (`Renderer.run`'s `options.pageId ?? null`) ever produces one.
    const { tree } = await runPipeline(md, reg, ctx, loadDeps, { cache: storage, pageId: '' });

    expect(serverRenderSpy).toHaveBeenCalledTimes(1);
    const node = tree.children[0] as unknown as { type: string; value: string };
    expect(node.type).toBe('html');
    expect(node.value).toContain('data-lang="preview-server-render-pipeline-fixture-2"');
  });

  it('dispatch omitted entirely: code fences and embed tags both stay completely untouched (existing unit-test behaviour)', async () => {
    const renderSpy = jest.fn();
    const renderer: CodeBlockRenderer = {
      cacheVersion: 1,
      previewPolicy: 'server-render',
      render: () => {
        renderSpy();
        return { html: '<div>should never appear</div>' };
      },
    };
    const reg = new RendererRegistryImpl();
    makeRendererScope(reg, PLUGIN, silentLogger).addCodeBlockRenderer('preview-server-render-no-dispatch-fixture', renderer);

    const md = ['```preview-server-render-no-dispatch-fixture', 'A -> B', '```'].join('\n');
    const ctx = { mode: 'save' as const, log: silentLogger, actor: { kind: 'system' as const } };
    const { tree } = await runPipeline(md, reg, ctx, loadDeps); // no `dispatch` argument at all

    expect(renderSpy).not.toHaveBeenCalled();
    const top = tree.children[0] as unknown as { type: string; lang?: string };
    expect(top.type).toBe('code');
    expect(top.lang).toBe('preview-server-render-no-dispatch-fixture');
  });
});

// feature-renderer-frontmatter — end-to-end (parser extension +
// core/frontmatter.ts transform) via the real pipeline, complementing
// core/frontmatter.test.ts's isolated unit coverage of the transform
// itself.
describe('frontmatter (feature-renderer-frontmatter)', () => {
  it('replaces a document-leading frontmatter block with crowiFrontmatter and renders the body normally — no thematicBreak/break artifacts from the frontmatter markers or content (AC-1)', async () => {
    const md = ['---', 'id: feature-foo', 'status: approved', '---', '', '# 見出し', '', 'body text'].join('\n');
    const { tree } = await runCore(md);

    expect(tree.children).toHaveLength(3);
    const fm = tree.children[0] as unknown as { type: string; entries: Array<{ key: string; value: string }> };
    expect(fm.type).toBe('crowiFrontmatter');
    expect(fm.entries).toEqual([
      { key: 'id', value: 'feature-foo' },
      { key: 'status', value: 'approved' },
    ]);

    const heading = tree.children[1] as unknown as { type: string; depth: number };
    expect(heading.type).toBe('heading');
    expect(heading.depth).toBe(1);
    expect(tree.children[2].type).toBe('paragraph');

    // The frontmatter markers never produce a horizontal rule, and its
    // content never reaches `remarkBreaks` — §D-3 step 8 / core/index.ts
    // ordering (frontmatter is the FIRST core plugin).
    const types = collectTypes(tree);
    expect(types).not.toContain('thematicBreak');
    expect(types).not.toContain('break');
  });

  it('leaves a mid-document `---` as an ordinary thematicBreak (AC-2)', async () => {
    const md = ['# Title', '', 'above', '', '---', '', 'below'].join('\n');
    const { tree } = await runCore(md);
    const types = tree.children.map((c) => c.type);
    expect(types).toContain('thematicBreak');
    expect(types).not.toContain('crowiFrontmatter');
  });

  it('renders an empty frontmatter block (`---` immediately followed by `---`) as nothing, with the body unaffected (AC-7)', async () => {
    const md = ['---', '---', '', '# Title', '', 'body'].join('\n');
    const { tree } = await runCore(md);
    expect(tree.children.map((c) => c.type)).toEqual(['heading', 'paragraph']);
  });
});

// GitHub Alerts, end-to-end through the REAL parser,
// which is the only place the recognition rule can honestly be tested:
// `core/github-alerts.test.ts` has to synthesize the mdast a marker
// produces, and the whole point of the raw-source gate is that several
// distinct sources collapse onto the SAME mdast (`\[!NOTE]`,
// `&#91;!NOTE]` and `[!NOTE]` all yield the identical text value).
describe('GitHub Alerts', () => {
  type AnyNode = { type: string; variant?: string; children?: AnyNode[]; value?: string; data?: Record<string, unknown> };

  const first = (tree: Root): AnyNode => tree.children[0] as unknown as AnyNode;

  describe('recognition', () => {
    it.each([
      ['NOTE', 'note'],
      ['TIP', 'tip'],
      ['IMPORTANT', 'important'],
      ['WARNING', 'warning'],
      ['CAUTION', 'caution'],
    ])('parses `> [!%s]` into a crowiAlert whose marker text and delimiter break survive', async (spelling, variant) => {
      const { tree } = await runCore(`> [!${spelling}]\n> body text\n`);
      const alert = first(tree);
      expect(alert.type).toBe('crowiAlert');
      expect(alert.variant).toBe(variant);
      expect(alert.data).toEqual({ hName: 'blockquote' });
      expect(alert.children?.[0].children).toEqual([{ type: 'text', value: `[!${spelling}]` }, { type: 'break' }, { type: 'text', value: 'body text' }]);
    });

    it('accepts a mixed-case marker and normalises the variant', async () => {
      const { tree } = await runCore('> [!Note]\n> body\n');
      expect(first(tree).variant).toBe('note');
    });

    it.each([
      ['tab/space padding after `>` and at the end of the marker line', '>\t [!WARNING] \t\n> body\n'],
      ['an indented (up to 3 spaces) block quote', '   > [!NOTE]\n   > body\n'],
      ['a marker line that ends the document without a body newline', '> [!NOTE]\n> body'],
    ])('still recognises %s', async (_label, md) => {
      const { tree } = await runCore(md);
      expect(first(tree).type).toBe('crowiAlert');
    });

    // The two line endings the marker delimiter can arrive as: a CRLF
    // (whose `\r` must not survive into any text value) and an explicit
    // two-space hard break (a `break` the PARSER makes, where the other
    // cases get theirs from `remarkBreaks`). Both must land on the same
    // marker / break / body children as the plain `\n` case above.
    it.each([
      ['a CRLF marker line', '> [!TIP]\r\n> body\r\n', 'tip', '[!TIP]'],
      ['a two-space hard-break marker line', '> [!NOTE]  \n> body\n', 'note', '[!NOTE]'],
    ])('recognises %s and keeps its delimiter as a break between the marker and the body', async (_label, md, variant, marker) => {
      const { tree } = await runCore(md);
      const alert = first(tree);
      expect(alert.type).toBe('crowiAlert');
      expect(alert.variant).toBe(variant);
      // `toMatchObject`, not `toEqual`: a hard break comes straight from
      // the parser and still carries its `position` here (`serializeMdast`
      // strips those before the AST is stored or sent), whereas the nodes
      // `remarkBreaks` rebuilds have none.
      expect(alert.children?.[0].children).toMatchObject([{ type: 'text', value: marker }, { type: 'break' }, { type: 'text', value: 'body' }]);
    });

    it.each([
      ['an unknown token', '> [!HINT]\n> body\n'],
      ['marker and body on the same line', '> [!NOTE] body\n'],
      ['same-line emphasis', '> [!NOTE] *body*\n'],
      ['same-line link', '> [!NOTE] [x](/a)\n'],
      ['same-line image', '> [!NOTE] ![a](/i.png)\n'],
      ['a backslash-escaped opening bracket', '> \\[!NOTE]\n> body\n'],
      ['an entity-encoded opening bracket', '> &#91;!NOTE]\n> body\n'],
    ])('leaves %s as an ordinary blockquote with its literal marker', async (_label, md) => {
      const { tree } = await runCore(md);
      const quote = first(tree);
      expect(quote.type).toBe('blockquote');
      expect(JSON.stringify(quote)).toContain('[!');
    });
  });

  describe('renderable body', () => {
    it.each([
      ['a marker with nothing else', '> [!NOTE]\n'],
      ['a body of only a link definition', '> [!NOTE]\n>\n> [a]: /a\n'],
      ['a body of only a footnote definition', '> [!NOTE]\n> [^f]: note\n'],
      ['a body of only an HTML comment', '> [!NOTE]\n>\n> <!-- c -->\n'],
    ])('leaves %s as an ordinary blockquote', async (_label, md) => {
      const { tree } = await runCore(md);
      expect(first(tree).type).toBe('blockquote');
    });

    it('converts as soon as a renderable block follows the non-renderable ones', async () => {
      const { tree } = await runCore('> [!NOTE]\n>\n> [a]: /a\n>\n> body\n');
      expect(first(tree).type).toBe('crowiAlert');
    });
  });

  describe('placement', () => {
    it('converts only the direct root child — a marker inside a list item stays a literal blockquote', async () => {
      const { tree } = await runCore('> [!NOTE]\n> body\n\n- > [!TIP]\n  > inner\n');
      expect(tree.children.map((c) => c.type)).toEqual(['crowiAlert', 'list']);
      expect(collectTypes(tree.children[1])).toContain('blockquote');
      expect(JSON.stringify(tree.children[1])).toContain('[!TIP]');
    });

    it('leaves a marker inside a nested block quote alone', async () => {
      const { tree } = await runCore('> > [!NOTE]\n> > body\n');
      expect(collectTypes(tree)).toEqual(['root', 'blockquote', 'blockquote', 'paragraph', 'text', 'break', 'text']);
    });

    it('keeps an ordinary nested block quote inside an alert body as nested content', async () => {
      const { tree } = await runCore('> [!NOTE]\n>\n> > quoted\n');
      const alert = first(tree);
      expect(alert.type).toBe('crowiAlert');
      expect(alert.children?.[1].type).toBe('blockquote');
    });

    it('never looks inside a fenced code block', async () => {
      const { tree } = await runCore('```\n> [!NOTE]\n> body\n```\n');
      expect(first(tree).type).toBe('code');
    });
  });

  describe('downstream transforms', () => {
    it('keeps the marker delimiter break AND turns every body newline into an ordinary break', async () => {
      const { tree } = await runCore('> [!NOTE]\n> line1\n> line2\n');
      expect(first(tree).children?.[0].children).toEqual([
        { type: 'text', value: '[!NOTE]' },
        { type: 'break' },
        { type: 'text', value: 'line1' },
        { type: 'break' },
        { type: 'text', value: 'line2' },
      ]);
    });

    it('recovers an unescaped raw-space link inside an alert body, leaves the escaped one literal, and records exactly one metadata entry', async () => {
      const { tree, metadata } = await runCore('> [!NOTE]\n> [label](/a b) and \\[esc\\](/c d)\n');
      const children = first(tree).children?.[0].children ?? [];
      expect(children.map((c) => c.type)).toEqual(['text', 'break', 'link', 'text', 'text']);
      expect(children[2]).toMatchObject({ type: 'link', url: '/a b' });
      expect(children[4]).toEqual({ type: 'text', value: '[esc](/c d)' });
      expect(metadata.rawSpaceLinks).toEqual(['/a b']);
    });
  });
});

// feature-renderer-break-normalization — real parser + GFM end-to-end,
// complementing `core/break-normalization.test.ts`'s isolated unit
// coverage of the transform itself. These cases exercise things only
// the real pipeline can prove: actual `remark-gfm` table shapes,
// interaction with `core/github-alerts.ts`'s ordering-sensitive marker
// check (D-5), and TOC/anchor coexistence with the transform.
describe('break-normalization (feature-renderer-break-normalization)', () => {
  type MdNode = { type: string; value?: string; children?: MdNode[] };

  it('AC-1: converts every accepted bare `<br>` variant in a paragraph, preserving surrounding text order', async () => {
    const { tree } = await runCore('x<br>y<br/>z<br />w');
    const paragraph = tree.children[0] as unknown as { children: MdNode[] };
    expect(paragraph.children.map((c) => c.type)).toEqual(['text', 'break', 'text', 'break', 'text', 'break', 'text']);
    expect(paragraph.children.filter((c) => c.type === 'text').map((c) => c.value)).toEqual(['x', 'y', 'z', 'w']);
  });

  it('AC-1: converts the case-insensitive `<BR>` / `<Br/>` / `<bR />` variants via the real parser too, preserving text order', async () => {
    const { tree } = await runCore('p<BR>q<Br/>r<bR />s');
    const paragraph = tree.children[0] as unknown as { children: MdNode[] };
    expect(paragraph.children.map((c) => c.type)).toEqual(['text', 'break', 'text', 'break', 'text', 'break', 'text']);
    expect(paragraph.children.filter((c) => c.type === 'text').map((c) => c.value)).toEqual(['p', 'q', 'r', 's']);
  });

  it('AC-2: retains an attribute-bearing `<br class="x">` as `html` via the real parser — not one of the 3 bare forms', async () => {
    const { tree } = await runCore('x<br class="x">y');
    const paragraph = tree.children[0] as unknown as { children: MdNode[] };
    expect(paragraph.children.map((c) => c.type)).toEqual(['text', 'html', 'text']);
    expect((paragraph.children[1] as MdNode).value).toBe('<br class="x">');
  });

  it('AC-1/AC-5: converts every bare `<br>` inside a single GFM table cell, preserving text order (`a<br>b<br>c`)', async () => {
    const md = ['| h |', '| --- |', '| a<br>b<br>c |'].join('\n');
    const { tree } = await runCore(md);
    const table = tree.children[0] as unknown as { children: Array<{ children: MdNode[] }> };
    const cell = table.children[1].children[0]; // children[0] is the header row
    expect(cell.children.map((c) => c.type)).toEqual(['text', 'break', 'text', 'break', 'text']);
    expect(cell.children.filter((c) => c.type === 'text').map((c) => c.value)).toEqual(['a', 'b', 'c']);
  });

  it("AC-3: `- x<br>y` converts — the bare `<br>`'s direct parent is the paragraph nested inside the listItem", async () => {
    const { tree } = await runCore('- x<br>y\n');
    const list = tree.children[0] as unknown as { children: Array<{ children: MdNode[] }> };
    const paragraph = list.children[0].children[0];
    expect(paragraph.children.map((c) => c.type)).toEqual(['text', 'break', 'text']);
  });

  it("AC-3: `- foo\\n\\n  <br>\\n` retains `html` — the bare `<br>`'s direct parent is the `listItem` itself (flow position)", async () => {
    const { tree } = await runCore('- foo\n\n  <br>\n');
    const list = tree.children[0] as unknown as { children: MdNode[] };
    const listItem = list.children[0];
    expect(listItem.children?.map((c) => c.type)).toEqual(['paragraph', 'html']);
    expect(listItem.children?.[1].value).toBe('<br>');
  });

  it('AC-4: retains a `<br>` directly co-located with a `white-space:pre` span', async () => {
    const { tree } = await runCore('<span style="white-space:pre">x<br>y</span>');
    const paragraph = tree.children[0] as unknown as { children: MdNode[] };
    expect(paragraph.children.map((c) => c.type)).toEqual(['html', 'text', 'html', 'text', 'html']);
    expect(paragraph.children[2].value).toBe('<br>');
  });

  it('AC-4: retains a `<br>` reachable only through an inline wrapper (`**strong**` sandwiched inside the same `white-space:pre` span)', async () => {
    const { tree } = await runCore('<span style="white-space:pre">**x<br>y**</span>');
    const paragraph = tree.children[0] as unknown as { children: MdNode[] };
    expect(paragraph.children.map((c) => c.type)).toEqual(['html', 'strong', 'html']);
    expect(paragraph.children[1].children?.map((c) => c.type)).toEqual(['text', 'html', 'text']);
  });

  it('AC-4/AC-5: judges contamination per `tableCell`, not per row — a raw-HTML cell stays `html` while its clean sibling in the SAME row still converts', async () => {
    const md = ['| a | b |', '| --- | --- |', '| <b>x</b> | a<br>b |'].join('\n');
    const { tree } = await runCore(md);
    const table = tree.children[0] as unknown as { children: Array<{ children: MdNode[] }> };
    const [cellA, cellB] = table.children[1].children;
    expect(cellA.children?.map((c) => c.type)).toEqual(['html', 'text', 'html']);
    expect(cellB.children?.map((c) => c.type)).toEqual(['text', 'break', 'text']);
  });

  it('AC-6: a GitHub Alerts marker whose next line is `> <br>` still promotes to `crowiAlert` (break-normalization runs AFTER github-alerts, D-5)', async () => {
    const { tree } = await runCore('> [!NOTE]\n> <br>\n');
    expect(tree.children[0].type).toBe('crowiAlert');
  });

  it('AC-6: a `<br>`-only heading still drops from the TOC and keeps a non-empty anchor, while its child is normalized to `break`', async () => {
    const { tree, metadata } = await runCore('### <br>');
    expect(metadata.toc).toEqual([]);
    const heading = tree.children[0] as unknown as { children: MdNode[]; data?: { hProperties?: { id?: string } } };
    expect(heading.data?.hProperties?.id).toBeTruthy();
    expect(heading.children.map((c) => c.type)).toEqual(['break']);
  });

  describe('generated html origin mark (node-renderer-origin)', () => {
    const runWith = (body: string, setup: (scope: ReturnType<typeof makeRendererScope>) => void) => {
      const reg = new RendererRegistryImpl();
      setup(makeRendererScope(reg, '@crowi/plugin-origin-test', silentLogger));
      return runPipeline(body, reg, { mode: 'save', log: silentLogger, actor: { kind: 'system' } }, loadDeps);
    };
    const htmlNodes = (tree: Root) => {
      const out: Array<{ value: string; data?: Record<string, unknown> }> = [];
      const walk = (n: unknown) => {
        const node = n as { type?: string; value?: string; data?: Record<string, unknown>; children?: unknown[] };
        if (node.type === 'html') out.push({ value: node.value ?? '', data: node.data });
        node.children?.forEach(walk);
      };
      walk(tree);
      return out;
    };

    it('marks a node a NodeRenderer turned from a non-html type into html', async () => {
      const { tree } = await runWith('Look at {{fm:x^2}}.', (scope) => {
        scope.addUnifiedPlugin(fakeMathUnifiedPlugin, { phase: 'transform' });
        scope.addNodeRenderer(FAKE_MATH_NODE_TYPE, fakeMathRenderer);
      });
      const [node] = htmlNodes(tree);
      expect(node.value).toBe('<span class="fake-math">x^2</span>');
      expect(node.data).toEqual({ g: 1 });
    });

    it('does not promote an author html node a NodeRenderer rewrites or leaves alone', async () => {
      const { tree } = await runWith('<b>one</b> <i>two</i>\n', (scope) => {
        scope.addNodeRenderer('html', (node) => {
          const html = node as unknown as { value: string };
          if (html.value === '<b>') html.value = '<img src=x onerror=alert(1)>';
        });
      });
      const nodes = htmlNodes(tree);
      expect(nodes.map((n) => n.value)).toContain('<img src=x onerror=alert(1)>');
      for (const node of nodes) expect(node.data?.g).toBeUndefined();
    });

    it('leaves html introduced by a plain unified plugin unmarked', async () => {
      const { tree } = await runWith('hello', (scope) => {
        scope.addUnifiedPlugin(
          () => (root: Root) => {
            root.children.push({ type: 'html', value: '<u>x</u>' });
          },
          { phase: 'transform' },
        );
      });
      const nodes = htmlNodes(tree);
      expect(nodes).toHaveLength(1);
      expect(nodes[0].data).toBeUndefined();
    });
  });
});

// The editor's highlighting runs the same corpus through its own parser (packages/web raw-space-link-extension.test.ts).
describe('raw-space link corpus parity with the editor', () => {
  const corpus: Array<{ name: string; markdown: string; destinations: string[] }> = JSON.parse(
    readFileSync(path.resolve(__dirname, '../../../api-contract/src/util/__fixtures__/raw-space-link-corpus.json'), 'utf8'),
  );

  it.each(corpus.map((row) => [row.name, row] as const))('%s', async (_name, row) => {
    const { metadata } = await runCore(row.markdown);
    expect(metadata.rawSpaceLinks).toEqual(row.destinations);
  });
});

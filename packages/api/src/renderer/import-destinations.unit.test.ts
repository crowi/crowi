/**
 * The data import lists a body's destinations with its own walk of the shared
 * parser and transforms (`@crowi/import-contract`). These checks fail when the
 * renderer starts to do something that walk does not know about.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { wikiLinkTargetToHref } from '@crowi/api-contract';
import { renderMdastToHast, sanitizeWebHast } from '@crowi/api-contract/html-sanitizer';
import {
  applyImageAttrs,
  applyMentions,
  applyRawSpaceLinks,
  applyWikiLinks,
  createCrowiProfileProcessor,
  type DestinationTransformObserver,
  enumerateBodyDestinations,
  enumerateBodyRewriteSites,
} from '@crowi/import-contract';
import type { PluginLogger } from '@crowi/plugin-api';
import type { Root } from 'mdast';

// Per-profile listing is not part of the package's public API.
import { type BodyDestination, enumerateProfileDestinations } from '../../../import-contract/src/body-destinations';
import { requireEsm } from '../../../import-contract/src/markdown-parser';
import { buildCorePlugins } from './core';
import { createPipelineEsmDepsLoader, type PipelineEsmDeps, runPipeline } from './pipeline';
import { makeRendererScope, RendererRegistryImpl } from './registry';

const silentLogger: PluginLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const loadDeps = createPipelineEsmDepsLoader();
const context = { mode: 'save' as const, log: silentLogger, actor: { kind: 'system' as const } };

type Profile = 'core' | 'katex';

/** The registry the profile stands for: empty, or with the actual `remark-math` registration. */
function registryFor(profile: Profile): RendererRegistryImpl {
  const registry = new RendererRegistryImpl();
  if (profile === 'katex') {
    const remarkMath = (requireEsm('remark-math') as { default: unknown }).default;
    makeRendererScope(registry, 'test').addUnifiedPlugin(function (this: unknown) {
      return (remarkMath as (...args: unknown[]) => unknown).apply(this, []);
    });
  }
  return registry;
}

type AnyNode = { type: string; url?: string; children?: AnyNode[]; tagName?: string; properties?: Record<string, unknown> };
const walk = (node: AnyNode, visit: (n: AnyNode) => void): void => {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
};

async function renderedUrls(body: string, profile: Profile): Promise<string[]> {
  const { tree } = await runPipeline(body, registryFor(profile), context, loadDeps);
  const urls: string[] = [];
  walk(tree as unknown as AnyNode, (node) => {
    if ((node.type === 'link' || node.type === 'image' || node.type === 'definition') && typeof node.url === 'string') urls.push(node.url);
  });
  return urls.sort();
}

/** A listed destination as the URL the renderer writes for it. */
const asUrl = (destination: BodyDestination): string => {
  if (destination.kind === 'wikilink') return wikiLinkTargetToHref(destination.address) ?? '#';
  if (destination.kind === 'mention') return `/user/${destination.address}`;
  return destination.address;
};

const listedUrls = (body: string, profile: Profile): string[] =>
  enumerateProfileDestinations(body, profile)
    .filter((d) => !d.kind.startsWith('html-'))
    .map(asUrl)
    .sort();

const CORPUS_DIR = path.join(__dirname, '__fixtures__', 'golden-corpus');
const corpusInputs = readdirSync(CORPUS_DIR)
  .filter((file) => file.endsWith('.json'))
  .flatMap((file) => (JSON.parse(readFileSync(path.join(CORPUS_DIR, file), 'utf8')) as { cases: Array<{ markdown?: string }> }).cases)
  .flatMap((testCase) => (testCase.markdown === undefined ? [] : [testCase.markdown]));

const INPUTS = [
  '[a](/x?q#f) ![i](<a b.png>) <http://x.example> www.x.example foo@bar.example',
  '[r][id] ![s][ID]\n\n[id]: http://d.example/1\n[id]: http://d.example/2',
  'x [^1]\n\n[^1]: see [n](/n) @z',
  '[[/a\\|B]] [[./p#h|x]] [[name]] [[/p]]\n\n| a |\n|---|\n| [[/a\\|B]] |',
  'interval [0, 1) https://a.example @bob',
  '[http://a.example/x @bob [[/p]]',
  'interval [0, 1) https://a.example \\[x](/a b)',
  '[x http://a.example \\[label\\](/a b)',
  '﻿\\[x](/a b)',
  '\\[x](/a b)',
  '![alt](foo){width=60% foo=@bob}',
  '![alt](foo){foo=@bob}',
  '[see [[/a]] @q](/b) [[a [l](/x y) b]]',
  '$[a](/m)$ @k and $$\n[b](/n)\n$$',
  '---\nk: [a](/b)\n---\n\n> [!NOTE]\n> @al <br>\n> [q](/q)',
  '![b](/img) [![b](/img)](/to)',
];

describe('parser and core transforms', () => {
  it('registers the same parser extensions as the listing uses', async () => {
    const deps = await loadDeps();
    const created: Array<ReturnType<PipelineEsmDeps['unified']>> = [];
    const capturing: PipelineEsmDeps = {
      ...deps,
      unified: () => {
        const processor = deps.unified();
        created.push(processor);
        return processor;
      },
    };
    await runPipeline('text', new RendererRegistryImpl(), context, async () => capturing);

    const listing = createCrowiProfileProcessor('core');
    listing.parse('text');
    for (const key of ['micromarkExtensions', 'fromMarkdownExtensions']) {
      expect((created[0].data(key) as unknown[]).length).toBe((listing.data(key) as unknown[]).length);
    }
  });

  it('has the core transforms the listing knows', async () => {
    const plugins = buildCorePlugins(await loadDeps(), '');
    if (plugins.length !== 10) {
      throw new Error(
        `A core transform was added or removed (${plugins.length} of 10). Decide whether it creates a link or changes the tree shape, and reflect it in @crowi/import-contract.`,
      );
    }
  });
});

describe('text notation transforms', () => {
  it('make the same tree and metadata with and without an observer', () => {
    const hit = new Set<string>();
    const observer: DestinationTransformObserver = {
      recognized: (notation) => {
        hit.add(notation);
      },
      split: () => {
        hit.add('split');
      },
      consumed: () => {
        hit.add('consumed');
      },
    };
    const transform = (body: string, profile: Profile, observed?: DestinationTransformObserver) => {
      const tree = createCrowiProfileProcessor(profile).parse(body);
      const metadata = { rawSpaceLinks: [], wikiLinks: [], mentions: [] };
      applyRawSpaceLinks(tree, body, metadata, observed);
      applyImageAttrs(tree, observed);
      applyWikiLinks(tree, metadata, observed);
      applyMentions(tree, metadata, observed);
      return { body, tree, metadata };
    };

    for (const profile of ['core', 'katex'] as const) {
      for (const body of [...corpusInputs, ...INPUTS]) {
        expect(transform(body, profile, observer)).toStrictEqual(transform(body, profile));
      }
    }
    expect([...hit].sort()).toEqual(['consumed', 'mention', 'raw-space-link', 'split', 'wikilink']);
  });
});

describe('listed destinations match the rendered AST', () => {
  it.each(['core', 'katex'] as const)('for every input of the %s profile', async (profile) => {
    for (const body of [...corpusInputs, ...INPUTS]) {
      expect({ body, urls: listedUrls(body, profile) }).toEqual({ body, urls: await renderedUrls(body, profile) });
    }
  });

  it('is the union of the profiles', () => {
    for (const body of INPUTS) {
      const union = new Set(
        [...enumerateProfileDestinations(body, 'core'), ...enumerateProfileDestinations(body, 'katex')].map((d) => JSON.stringify(d.location)),
      );
      expect(new Set(enumerateBodyDestinations(body).map((d) => JSON.stringify(d.location)))).toEqual(union);
    }
  });

  it.each([
    '&#64;alice と @alice',
    '&#97;@bob &#64;alice',
    'a\\@alice &#64;bob',
    '&#64;alice x&#65;@bob',
    '&#64;alice a\\@bob',
  ])('fails, rather than guessing, where the renderer recognises a person: %j', async (body) => {
    expect((await renderedUrls(body, 'core')).some((url) => url.startsWith('/user/'))).toBe(true);
    expect(() => enumerateBodyDestinations(body)).toThrow(expect.objectContaining({ code: 'import.link.unlocated_destination' }));
  });
});

describe('raw HTML destinations of the actual renderer output', () => {
  const POLICIES = ['strict', 'relaxed'] as const;
  const WRAPS = [false, true];
  const MARKDOWN_URL = 'https://markdown.invalid/';

  /**
   * The URL attributes raw HTML puts into the final HAST. Markdown's own URLs
   * are replaced by a marker first, so they can be told apart in the output.
   */
  const finalUrls = (rendered: unknown, policy: (typeof POLICIES)[number], sectionWrap: boolean): string[] => {
    const tree = structuredClone(rendered) as Root;
    let n = 0;
    walk(tree as unknown as AnyNode, (node) => {
      if (node.url !== undefined) node.url = `${MARKDOWN_URL}${(n += 1)}`;
    });
    const result = sanitizeWebHast(renderMdastToHast(tree, { sectionWrap }) as never, {
      policy,
      slotNonce: '1'.repeat(32),
      iframeOrigins: { webOrigin: 'https://web.invalid', apiOrigin: 'https://api.invalid', artifactOrigin: null },
    });
    expect(result.failure).toBeUndefined();
    const urls = new Set<string>();
    walk(result.tree as unknown as AnyNode, (node) => {
      const value = node.tagName === 'a' ? node.properties?.href : node.tagName === 'img' || node.tagName === 'iframe' ? node.properties?.src : undefined;
      // Footnote references and back references are made from Markdown without a link node.
      if (value !== undefined && !String(value).startsWith(MARKDOWN_URL) && !/^#(user-content-)?fn/.test(String(value))) urls.add(String(value));
    });
    return [...urls].sort();
  };

  const htmlAddresses = (destinations: BodyDestination[]): string[] =>
    [...new Set(destinations.filter((d) => d.kind.startsWith('html-')).map((d) => d.address))].sort();

  const throwing = async (): Promise<PipelineEsmDeps> => {
    const deps = await loadDeps();
    return {
      ...deps,
      shikiHighlighter: {
        ...deps.shikiHighlighter,
        codeToHtml: () => {
          throw new Error('boom');
        },
      },
    };
  };

  const around = (fence: string): string => `<a href="/wrong">\n\n${fence}\n\n</a>`;

  /** `listed` but not in `strict` / `relaxed` is what another configuration, form or the URL gate drops. */
  const FIXTURES: Array<{ name: string; body: string; listed: string[]; strict: string[]; relaxed: string[]; codeBlocks?: 'plain' | 'generated' }> = [
    {
      name: 'an unknown leading tag',
      body: '<exampletag>\n<a href="/no">x</a>\n</exampletag>\n\n<example-tag>\n<a href="/yes">x</a>\n</example-tag>',
      listed: ['/yes'],
      strict: ['/yes'],
      relaxed: ['/yes'],
    },
    { name: 'an unclosed textarea', body: '<div><textarea><a href="/other">x</a></div>', listed: ['/other'], strict: ['/other'], relaxed: ['/other'] },
    {
      name: 'closed code content',
      body: '<div><script><a href="/no">x</a></script><a href="/after">y</a></div>\n\n<textarea><a href="/no2">x</a></textarea>',
      listed: ['/after'],
      strict: ['/after'],
      relaxed: ['/after'],
    },
    {
      name: 'raw chunks of one run',
      body: '<a href="/open">\n\ntext\n\n</a>\n\n<!-- c -->\n\n<img src="/run.png">',
      listed: ['/open', '/run.png'],
      strict: ['/open', '/run.png'],
      relaxed: ['/open', '/run.png'],
    },
    { name: 'attributes the parser copies', body: '<p><a href="/x">one</p><p>two</p>', listed: ['/x'], strict: ['/x'], relaxed: ['/x'] },
    {
      name: 'the URL gate and the relaxed-only frame',
      body: '<a href="javascript:alert(1)">j</a>\n\n<iframe src="https://ok.example/e"></iframe>\n\n<iframe src="report.html"></iframe>\n\n[m](/md)',
      listed: ['https://ok.example/e', 'javascript:alert(1)', 'report.html'],
      strict: [],
      relaxed: ['https://ok.example/e'],
    },
    {
      name: 'headings around HTML',
      body: '# t\n\n<a href="/h">x</a>\n\n## u\n\n<img src="/u.png">',
      listed: ['/h', '/u.png'],
      strict: ['/h', '/u.png'],
      relaxed: ['/h', '/u.png'],
    },
    { name: 'code without a language', body: around('```\nc\n```'), listed: ['/wrong'], strict: ['/wrong'], relaxed: ['/wrong'], codeBlocks: 'plain' },
    // The anchor is lost around highlighted code: it is listed for the other form of the block.
    { name: 'code of a bundled language', body: around('```js\nc\n```'), listed: ['/wrong'], strict: [], relaxed: [], codeBlocks: 'generated' },
    { name: 'code of an unknown language', body: around('```zzz\nc\n```'), listed: ['/wrong'], strict: ['/wrong'], relaxed: ['/wrong'], codeBlocks: 'plain' },
  ];

  it.each(FIXTURES)('are listed, and the difference is pinned: $name', async ({ body, listed, strict, relaxed, codeBlocks }) => {
    const { tree } = await runPipeline(body, new RendererRegistryImpl(), context, loadDeps);
    expect(htmlAddresses(enumerateProfileDestinations(body, 'core'))).toEqual(listed);
    for (const sectionWrap of WRAPS) {
      for (const policy of POLICIES) {
        const output = finalUrls(tree, policy, sectionWrap);
        expect(output).toEqual(policy === 'strict' ? strict : relaxed);
        // Listed under this one configuration only, it is exactly the output.
        const only = enumerateProfileDestinations(body, 'core', { codeBlocks: codeBlocks ?? 'plain', sectionWrap, policy });
        expect(htmlAddresses(only)).toEqual(output);
      }
    }
  });

  it('are listed with a failing highlighter', async () => {
    const body = around('```js\nc\n```');
    const { tree } = await runPipeline(body, new RendererRegistryImpl(), context, throwing);
    for (const sectionWrap of WRAPS) {
      for (const policy of POLICIES) expect(finalUrls(tree, policy, sectionWrap)).toEqual(['/wrong']);
    }
    expect(htmlAddresses(enumerateBodyDestinations(body))).toEqual(['/wrong']);
  });

  it.each(['core', 'katex'] as const)('are listed for every corpus and fixed input of the %s profile', async (profile) => {
    for (const body of [...corpusInputs, ...INPUTS, ...FIXTURES.map((fixture) => fixture.body)]) {
      const { tree } = await runPipeline(body, registryFor(profile), context, loadDeps);
      const listed = new Set(htmlAddresses(enumerateProfileDestinations(body, profile)));
      for (const sectionWrap of WRAPS) {
        for (const policy of POLICIES) {
          expect({ body, unlisted: finalUrls(tree, policy, sectionWrap).filter((url) => !listed.has(url)) }).toEqual({ body, unlisted: [] });
        }
      }
    }
  });
});

describe('projected heading ids', () => {
  const HEADINGS = [
    '# Same\n\n# Same\n\n## Same',
    '# 日本語の見出し\n\n## 日本語の見出し\n\n### 🎉',
    '# \\_r_1\\_\n\n## `code` *em* [l](/l) @al [[/w]]',
    '# $x$ tail\n\n> ## in a quote\n\n<h2 id="raw">raw</h2>\n\n- # in a list',
    '---\nk: v\n---\n\n# after frontmatter <br>\n\nsetext\n===',
  ];

  /** The ids of the headings Markdown made, as the final output of the renderer's tree carries them. */
  const renderedIds = (tree: Root, sectionWrap: boolean, policy: 'strict' | 'relaxed'): string[] => {
    const made = new Set<unknown>();
    walk(tree as unknown as AnyNode, (node) => {
      const data = (node as { data?: { hProperties?: { id?: unknown } } }).data;
      if (node.type === 'heading') made.add(data?.hProperties?.id);
    });
    const result = sanitizeWebHast(renderMdastToHast(structuredClone(tree), { sectionWrap }) as never, { policy, slotNonce: '1'.repeat(32) });
    const ids: string[] = [];
    walk(result.tree as unknown as AnyNode, (node) => {
      const id = node.properties?.id;
      if (/^h[1-6]$/.test(node.tagName ?? '') && typeof id === 'string' && made.has(id)) ids.push(id);
    });
    return ids;
  };

  it.each(['core', 'katex'] as const)('match the rendered ones for every input of the %s profile', async (profile) => {
    let compared = 0;
    for (const body of [...corpusInputs, ...INPUTS, ...HEADINGS]) {
      const { tree } = await runPipeline(body, registryFor(profile), context, loadDeps);
      const { rendered } = enumerateBodyRewriteSites(body);
      // Without a `$` only the core profile is read.
      const read = body.includes('$') ? profile : 'core';
      for (const sectionWrap of [false, true]) {
        // The section form exists only for a body with a heading.
        const form = sectionWrap && rendered.some((entry) => entry.configuration.includes('/section/')) ? 'section' : 'flat';
        for (const policy of ['strict', 'relaxed'] as const) {
          const configuration = `${read}/source/plain/${form}/${policy}`;
          const projected = rendered.filter((entry) => entry.configuration === configuration && entry.headingId !== null).map((entry) => entry.headingId);
          const expected = renderedIds(tree as Root, sectionWrap, policy);
          expect({ body, ids: projected }).toEqual({ body, ids: expected });
          compared += expected.length;
        }
      }
    }
    expect(compared).toBeGreaterThan(20);
  });
});

describe('plugin renderer registrations', () => {
  const PACKAGES_DIR = path.resolve(__dirname, '..', '..', '..');
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return sources(full);
      return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : [];
    });

  it('are the ones the listing covers', () => {
    const counts: Record<string, Record<string, number>> = {};
    for (const name of readdirSync(PACKAGES_DIR).filter((dir) => dir.startsWith('plugin-'))) {
      for (const file of sources(path.join(PACKAGES_DIR, name, 'src'))) {
        for (const match of readFileSync(file, 'utf8').matchAll(
          /\.\s*(addUnifiedPlugin|addNodeRenderer|addCodeBlockRenderer|addEmbedTag|addUrlInlineExpander)\s*\(/g,
        )) {
          counts[name] ??= {};
          counts[name][match[1]] = (counts[name][match[1]] ?? 0) + 1;
        }
      }
    }
    // A new registration can add link syntax or change the parse: cover it in @crowi/import-contract first.
    expect(counts).toEqual({
      'plugin-renderer-crowi-legacy': { addUnifiedPlugin: 1 },
      'plugin-renderer-katex': { addUnifiedPlugin: 1, addNodeRenderer: 2 },
      'plugin-renderer-mermaid': { addCodeBlockRenderer: 1 },
      'plugin-renderer-plantuml': { addCodeBlockRenderer: 2 },
    });
  });
});

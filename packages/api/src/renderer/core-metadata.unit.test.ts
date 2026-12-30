import { buildCoreMetadataPlugins, buildCorePlugins } from './core';
import { remarkNormalizeHtmlBreaks } from './core/break-normalization';
import { remarkCodeBlockLanguages } from './core/code-blocks';
import { makeFrontmatterPlugin } from './core/frontmatter';
import { remarkImageAttrs } from './core/image-attrs';
import { remarkMentions } from './core/mentions';
import { remarkWikiLinks } from './core/wikilinks';
import { createPipelineEsmDepsLoader, runCoreMetadata } from './pipeline';
import { RendererRegistryImpl } from './registry';

const mockLoadedIds: string[] = [];
jest.mock('jiti', () => {
  const actual = jest.requireActual('jiti');
  return {
    ...actual,
    createJiti: (...args: unknown[]) => {
      const jiti = actual.createJiti(...args);
      return (id: string) => {
        mockLoadedIds.push(id);
        return jiti(id);
      };
    },
  };
});

const EMPTY = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [], rawSpaceLinks: [], relativeLinks: [] };

afterEach(() => {
  jest.restoreAllMocks();
});

describe('core transform lists', () => {
  it('has 9 metadata transforms, and the normal list adds one right before break normalization', async () => {
    const deps = await createPipelineEsmDepsLoader()();
    const core = buildCoreMetadataPlugins(deps, '');
    const normal = buildCorePlugins(deps, '');

    expect(core).toHaveLength(9);
    expect(normal).toHaveLength(10);
    for (const list of [core, normal]) {
      expect(list[0]).toBe(makeFrontmatterPlugin);
      expect(list.slice(4, 8)).toEqual([remarkImageAttrs, remarkWikiLinks, remarkMentions, remarkCodeBlockLanguages]);
      expect(list[list.length - 1]).toBe(remarkNormalizeHtmlBreaks);
    }
    expect(core.indexOf(remarkNormalizeHtmlBreaks)).toBe(8);
    expect(normal.indexOf(remarkNormalizeHtmlBreaks)).toBe(9);
  });
});

describe('runCoreMetadata', () => {
  it('returns fresh empty metadata for an empty body without loading any dependency', () => {
    mockLoadedIds.length = 0;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const isolated = require('./pipeline') as typeof import('./pipeline');
      const first = isolated.runCoreMetadata('');
      const second = isolated.runCoreMetadata('');

      expect(first).toEqual(EMPTY);
      for (const key of Object.keys(EMPTY) as Array<keyof typeof EMPTY>) expect(first[key]).not.toBe(second[key]);
    });
    expect(mockLoadedIds).toEqual([]);
  });

  it('reaches no plugin, network or shiki', () => {
    const forbidden = () => {
      throw new Error('the core-only path must not reach this');
    };
    const spies = [
      jest.spyOn(RendererRegistryImpl.prototype, 'getTransformPlugins').mockImplementation(forbidden),
      jest.spyOn(RendererRegistryImpl.prototype, 'getRegisteredNodeTypes').mockImplementation(forbidden),
      jest.spyOn(RendererRegistryImpl.prototype, 'getEmbedTag').mockImplementation(forbidden),
      jest.spyOn(globalThis, 'fetch').mockImplementation(forbidden),
    ];
    mockLoadedIds.length = 0;

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const isolated = require('./pipeline') as typeof import('./pipeline');
      const metadata = isolated.runCoreMetadata(
        '```ts\nconst a = 1;\n```\n\n![i](https://example.org/a.png)\n\nhttps://example.org\n\n@[card](https://example.org)\n\nhi @name',
      );
      expect(metadata.codeBlockLanguages).toEqual(['ts']);
      expect(metadata.mentions.map((mention) => mention.username)).toEqual(['name']);
    });

    expect(mockLoadedIds).toContain('unified');
    expect(mockLoadedIds).not.toContain('shiki');
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('parses a whitespace-only body', () => {
    expect(runCoreMetadata(' \n\n ')).toEqual(EMPTY);
  });

  it('does not mix results between interleaved calls', async () => {
    const first = '# One\n\n[[/a]] @alice [r](./a)';
    const second = '# Two\n\n[[/b]] @bob [r](./b)';
    const alone = [runCoreMetadata(first), runCoreMetadata(second)];

    const interleaved = await Promise.all([first, second, first, second].map(async (body) => runCoreMetadata(body)));

    expect(interleaved).toEqual([...alone, ...alone]);
    expect(alone[0]).not.toEqual(alone[1]);
  });
});

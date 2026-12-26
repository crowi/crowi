import type { PluginLogger } from '@crowi/plugin-api';
import { collectHeadings, sliceSection } from '../heading-sections';
import { createPipelineEsmDepsLoader, runPipeline } from '../pipeline';
import { makeRendererScope, RendererRegistryImpl } from '../registry';

/**
 * AC-7 — a parser-extension plugin changes what the document's headings are, so a section reader that parsed
 * differently from the toc builder would hand out anchors the toc never listed. The fixture stands in for
 * `remark-math` (a micromark syntax extension registered via `addUnifiedPlugin({ phase: 'transform' })`): it makes a
 * `$$ ... $$` block opaque, hiding a `# A` inside it from the heading scan.
 */

const silentLogger: PluginLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const loadDeps = createPipelineEsmDepsLoader();

const MATTER = [{ type: 'fakeMath', fence: '$$', anywhere: true }];

const makeRegistry = async () => {
  const { remarkFrontmatter } = await loadDeps();
  const registry = new RendererRegistryImpl();
  const scope = makeRendererScope(registry, '@crowi/plugin-fixture-math-block', silentLogger);
  scope.addUnifiedPlugin(
    function fakeMathBlock(this: unknown) {
      return (remarkFrontmatter as unknown as (this: unknown, options: unknown) => unknown).call(this, MATTER);
    },
    { phase: 'transform' },
  );
  return registry;
};

const run = (source: string, registry: RendererRegistryImpl) =>
  runPipeline(source, registry, { mode: 'read', log: silentLogger, actor: { kind: 'system' } }, loadDeps);

describe('heading sections stay in step with the toc under a parser-extension plugin (AC-7)', () => {
  const bodies = [
    '$$\n# A\n$$\n\n# A\nreal a',
    '---\ntitle: x\n---\n\n# <b>Bold</b> head\n\n## 日本語の見出し\n\n## 🎉\n\n## 🎉\n\n$$\n## hidden\n$$\n\n## Tail',
    '> [!NOTE]\n> alert\n\n## After alert\n\n## After alert\nz',
  ];

  it.each(bodies.map((body, i) => [i, body] as const))('selectable anchors equal the toc anchors (body %i)', async (_i, body) => {
    const registry = await makeRegistry();
    const result = await run(body, registry);
    const located = collectHeadings(body, result);
    const selectable = located.toc.filter((entry) => sliceSection(located, entry.anchorId) !== null).map((entry) => entry.anchorId);
    expect(selectable).toEqual(result.metadata.toc.map((entry) => entry.anchorId));
    expect(selectable.length).toBeGreaterThan(0);
  });

  it('a names the real heading after the $$ block, and without the plugin there are two A headings', async () => {
    const body = '$$\n# A\n$$\n\n# A\nreal a';
    const withPlugin = collectHeadings(body, await run(body, await makeRegistry()));
    expect(withPlugin.toc.map((entry) => entry.anchorId)).toEqual(['a']);
    expect(sliceSection(withPlugin, 'a')?.body).toBe('# A\nreal a');

    const control = collectHeadings(body, await run(body, new RendererRegistryImpl()));
    expect(control.toc.map((entry) => entry.anchorId)).toEqual(['a', 'a-1']);
  });
});

import type { PluginLogger } from '@crowi/plugin-api';
import { collectHeadings, type HeadingSection, sliceSection } from './heading-sections';
import { createPipelineEsmDepsLoader, type PipelineResult, runPipeline } from './pipeline';
import { RendererRegistryImpl } from './registry';

const silentLogger: PluginLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const loadDeps = createPipelineEsmDepsLoader();

const run = (source: string) => runPipeline(source, new RendererRegistryImpl(), { mode: 'read', log: silentLogger, actor: { kind: 'system' } }, loadDeps);

const locate = async (source: string, edit?: (result: PipelineResult) => void) => {
  const result = await run(source);
  edit?.(result);
  return collectHeadings(source, result);
};

const sectionBody = async (source: string, anchor: string): Promise<string | null> => {
  const section: HeadingSection | null = sliceSection(await locate(source), anchor);
  return section ? section.body : null;
};

describe('heading sections', () => {
  it('slices a middle, a last, a nested and a shallower-ended section (AC-1)', async () => {
    const md = ['# Top', 'intro', '', '## A', 'a body', '', '### A1', 'a1 body', '', '## B', 'b body', '', '# Next', 'tail'].join('\n');
    expect(await sectionBody(md, 'a')).toBe('## A\na body\n\n### A1\na1 body');
    expect(await sectionBody(md, 'a1')).toBe('### A1\na1 body');
    expect(await sectionBody(md, 'b')).toBe('## B\nb body');
    expect(await sectionBody(md, 'next')).toBe('# Next\ntail');
    expect(await sectionBody(md, 'top')).toBe('# Top\nintro\n\n## A\na body\n\n### A1\na1 body\n\n## B\nb body');
  });

  it('returns level and text from the toc entry and null for an unknown or differently-cased anchor', async () => {
    const located = await locate('## Hello World\nbody');
    expect(sliceSection(located, 'hello-world')).toMatchObject({ anchorId: 'hello-world', level: 2, text: 'Hello World' });
    expect(sliceSection(located, 'Hello-World')).toBeNull();
    expect(sliceSection(located, 'nope')).toBeNull();
  });

  it('selects duplicate headings by x and x-1 (AC-2)', async () => {
    const md = '## x\nfirst\n\n## x\nsecond';
    expect(await sectionBody(md, 'x')).toBe('## x\nfirst');
    expect(await sectionBody(md, 'x-1')).toBe('## x\nsecond');
  });

  it('selects symbol-only headings as section and section-1 (AC-3)', async () => {
    const md = '## 🎉\none\n\n## 🎉\ntwo';
    expect(await sectionBody(md, 'section')).toBe('## 🎉\none');
    expect(await sectionBody(md, 'section-1')).toBe('## 🎉\ntwo');
  });

  it('treats setext headings as starts and boundaries (AC-4)', async () => {
    const md = 'Title\n=====\nintro\n\nSub\n---\nsub body\n\n# After\nz';
    expect(await sectionBody(md, 'title')).toBe('Title\n=====\nintro\n\nSub\n---\nsub body');
    expect(await sectionBody(md, 'sub')).toBe('Sub\n---\nsub body');
  });

  it('does not read # lines in fenced code or frontmatter as headings (AC-5)', async () => {
    const md = ['---', '# not a heading', 'k: v', '---', '', '## Real', 'text', '```', '# in code', '```', 'more', '', '## Last', 'end'].join('\n');
    const located = await locate(md);
    expect(located.toc.map((t) => t.anchorId)).toEqual(['real', 'last']);
    expect(sliceSection(located, 'real')?.body).toBe('## Real\ntext\n```\n# in code\n```\nmore');
  });

  it('keeps the quote prefix of a quoted heading, and a toc-less heading still bounds a section (AC-6)', async () => {
    const quoted = '> ## Quoted\n> body\n\n## After';
    expect(await sectionBody(quoted, 'quoted')).toBe('> ## Quoted\n> body');

    const md = '## A\nbody\n\n### <br>\nhidden\n\n### C\nc';
    const located = await locate(md);
    expect(located.toc.map((t) => t.anchorId)).toEqual(['a', 'c']);
    expect(sliceSection(located, 'a')?.body).toBe('## A\nbody\n\n### <br>\nhidden\n\n### C\nc');
    const h = await locate('## A\nbody\n\n## <br>\nhidden\n\n## C\nc');
    expect(sliceSection(h, 'a')?.body).toBe('## A\nbody');
  });

  it('ignores a heading whose position was removed (AC-6)', async () => {
    const md = '## A\na\n\n## B\nb\n\n## C\nc';
    const located = await locate(md, (result) => {
      const b = result.tree.children.find((n) => n.type === 'heading' && n.data && (n.data as { hProperties?: { id?: string } }).hProperties?.id === 'b');
      delete (b as { position?: unknown }).position;
    });
    expect(sliceSection(located, 'b')).toBeNull();
    expect(sliceSection(located, 'a')?.body).toBe('## A\na\n\n## B\nb');
  });

  it('parses and slices the same BOM-less source, and handles CR and CRLF line ends (AC-8)', async () => {
    const bomFree = '## A\nbody\n\n## B\nb';
    expect(await sectionBody(bomFree, 'b')).toBe('## B\nb');
    expect(await sectionBody(bomFree.replace(/\n/g, '\r'), 'a')).toBe('## A\rbody');
    expect(await sectionBody(bomFree.replace(/\n/g, '\r'), 'b')).toBe('## B\rb');
    expect(await sectionBody(bomFree.replace(/\n/g, '\r\n'), 'a')).toBe('## A\r\nbody');
    expect(await sectionBody(`${bomFree.replace(/\n/g, '\r\n')}\r\n`, 'b')).toBe('## B\r\nb');
  });
});

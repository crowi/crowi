// The one definition of how a Crowi page body is parsed. The renderer builds its
// processor from here, so the import's destination listing cannot drift from
// what a page shows.
import { createJiti } from 'jiti';
import type { Root } from 'mdast';

export type BodyParserProfile = 'core' | 'katex';

export interface CrowiMarkdownProcessor {
  use(plugin: unknown, options?: unknown): CrowiMarkdownProcessor;
  parse(input: string): Root;
  runSync(tree: Root): Root;
  data(key: string): unknown;
}

export interface CrowiMarkdownParserDeps {
  unified: () => CrowiMarkdownProcessor;
  remarkParse: unknown;
  remarkGfm: unknown;
  remarkFrontmatter: unknown;
}

/** A new processor on every call; callers add their own plugins to it. */
export function createCrowiMarkdownProcessor(deps: CrowiMarkdownParserDeps): CrowiMarkdownProcessor {
  return deps.unified().use(deps.remarkParse).use(deps.remarkGfm).use(deps.remarkFrontmatter, ['yaml']);
}

// The parser packages are ESM only and are read when first needed, not at
// module load: importing this package must not pull them into a renderer boot.
let jitiInstance: ReturnType<typeof createJiti> | null = null;

// jiti resolves the path on disk on every call, even for a module it has already loaded.
const loadedModules = new Map<string, unknown>();

export function requireEsm(id: string): unknown {
  if (!loadedModules.has(id)) {
    jitiInstance ??= createJiti(__filename, { interopDefault: true });
    loadedModules.set(id, jitiInstance(id));
  }
  return loadedModules.get(id);
}

export const defaultExport = (id: string): unknown => (requireEsm(id) as { default: unknown }).default;

let cachedDeps: CrowiMarkdownParserDeps | null = null;

export function loadCrowiMarkdownParserDeps(): CrowiMarkdownParserDeps {
  cachedDeps ??= {
    unified: (requireEsm('unified') as { unified: () => CrowiMarkdownProcessor }).unified,
    remarkParse: defaultExport('remark-parse'),
    remarkGfm: defaultExport('remark-gfm'),
    remarkFrontmatter: defaultExport('remark-frontmatter'),
  };
  return cachedDeps;
}

/** `katex` adds `remark-math`, which changes what parses as text; nothing generates KaTeX HTML. */
export function createCrowiProfileProcessor(profile: BodyParserProfile): CrowiMarkdownProcessor {
  const processor = createCrowiMarkdownProcessor(loadCrowiMarkdownParserDeps());
  if (profile === 'katex') processor.use(defaultExport('remark-math'));
  return processor;
}

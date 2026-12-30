/**
 * The caller-chosen ids, dates and cursor of page creation and the authorization helpers are internal: no HTTP, MCP,
 * collab or plugin path can name them.
 */
import fs from 'node:fs';
import path from 'node:path';

const PACKAGES = path.resolve(__dirname, '..', '..', '..', '..');
const API = path.join(PACKAGES, 'api', 'src');

const sources = (dir: string): { file: string; source: string }[] =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((entry) => entry.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.test-d.ts') && !/(^|\/)(test|node_modules)\//.test(file))
    .map((file) => ({
      file: path.relative(PACKAGES, path.join(dir, file)),
      source: fs.readFileSync(path.join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/.*$/gm, ''),
    }));

const api = sources(API);
const filesNaming = (from: typeof api, name: RegExp) =>
  from
    .filter(({ source }) => name.test(source))
    .map(({ file }) => file)
    .sort();

const surfaces = [
  ...['hono', 'mcp', 'collab', 'plugin'].map((dir) => path.join(API, dir)),
  ...fs
    .readdirSync(PACKAGES)
    .filter((name) => name === 'collab' || name.startsWith('plugin-'))
    .map((name) => path.join(PACKAGES, name, 'src')),
].flatMap(sources);

describe('inputs only core internals may choose', () => {
  it.each([
    'prepareHierarchyCreation',
    'ReservedCreation',
    'issueCreationPublicationContentWrite',
    'createSnapshot',
    'claimSnapshotManifest',
    'manifestId',
    'importReservation',
    'beginImportedRevisionWrite',
    'findActiveUserIdsPrimary',
    'evaluateBindingLevel',
    'BindingActor',
    'issueImportCreationContext',
  ])('no HTTP, MCP, collab or plugin source names %s', (name) => {
    expect(surfaces.length).toBeGreaterThan(0);
    expect(filesNaming(surfaces, new RegExp(`\\b${name}\\b`))).toEqual([]);
  });

  it('the collab allocator passes no options to the content sequence', () => {
    const calls = surfaces.flatMap(({ source }) => source.match(/\ballocateContentSequence\([^)]*\)/g) ?? []);
    expect(calls).toEqual(['allocateContentSequence(crowi, pageId, revisionId)']);
  });

  it('only the module that declares them issues or names an import creation', () => {
    expect(filesNaming(api, /\bissueImportCreationContext\b/)).toEqual([
      'api/src/repository/mongoose/import-page-creation-repository.ts',
      'api/src/service/page-access/import-creation.ts',
    ]);
    expect(filesNaming(api, /\bprepareImportedPageCreation\b/)).toEqual([
      'api/src/models/page.ts',
      'api/src/repository/mongoose/import-page-creation-repository.ts',
      'api/src/service/page-access/page-write-registry.ts',
    ]);
    expect(filesNaming(api, /\bensureCreationGenesisPolicy\b/)).toEqual([
      'api/src/repository/mongoose/import-page-creation-repository.ts',
      'api/src/service/page-access/creation-genesis-policy.ts',
    ]);
  });

  it('no core caller between those surfaces and the functions supplies one', () => {
    expect(filesNaming(api, /\bimportReservation\b/)).toEqual([
      'api/src/repository/mongoose/import-ordered-history-repository.ts',
      'api/src/repository/mongoose/import-page-creation-repository.ts',
      'api/src/service/page-history/content-sequence.ts',
    ]);
    // plan-types only declares the id an import plan reserves; it calls none of the functions that accept one.
    // plan-allocation.ts only allocates the ids and checks their absence; it calls no authorization function.
    expect(filesNaming(api, /\bmanifestId\b/)).toEqual([
      'api/src/models/page-access-snapshot-manifest.ts',
      'api/src/repository/mongoose/import-page-creation-repository.ts',
      'api/src/service/import/page-publication.ts',
      'api/src/service/import/plan-allocation.ts',
      'api/src/service/import/plan-types.ts',
      'api/src/service/page-access/creation-genesis-policy.ts',
      // Only into the import's request fingerprint.
      'api/src/service/page-access/hierarchy-creation.ts',
      'api/src/service/page-access/import-creation.ts',
      'api/src/service/page-access/policy-bindings.ts',
    ]);
    expect(filesNaming(api, /\bprepareHierarchyCreation\b/)).toEqual(['api/src/models/page.ts', 'api/src/service/page-access/hierarchy-creation.ts']);
    expect(filesNaming(api, /\bReservedCreation\b/)).toEqual(['api/src/service/page-access/hierarchy-creation.ts']);
    // The import's creation is the one caller that reserves ids, from the values its context fixed.
    const pageModel = api.find(({ file }) => file === 'api/src/models/page.ts')?.source ?? '';
    const imported = pageModel.match(/pageSchema\.statics\.prepareImportedPageCreation = [\s\S]*?\n {2}\};/)?.[0] ?? '';
    expect(imported).toMatch(/\breserved: \{/);
    expect(pageModel.replace(imported, '')).not.toMatch(/\breserved\b\s*[:,}]/);
    expect(filesNaming(api, /\bfindActiveUserIdsPrimary\(crowi, \{[^}]*\bafter\b/)).toEqual(['api/src/service/page-authorization-evaluator.ts']);

    expect(filesNaming(api, /\bissueCreationPublicationContentWrite\b/)).toEqual([
      'api/src/service/page-access/hierarchy-creation.ts',
      'api/src/service/page-authorization-write.ts',
    ]);
    const hierarchy = api.find(({ file }) => file === 'api/src/service/page-access/hierarchy-creation.ts');
    const publication = hierarchy?.source.match(/issueCreationPublicationContentWrite\(\{[\s\S]*?\n {4}\}\);/)?.[0];
    expect(publication).toContain('reauthorize');
    // Only an import names the publication's `updatedAt`: the attribution of its planned seed.
    expect(publication?.match(/^.*updatedAt.*$/gm)).toEqual(['      ...(seedAttribution ? { updatedAt: seedAttribution.createdAt } : {}),']);
  });
});

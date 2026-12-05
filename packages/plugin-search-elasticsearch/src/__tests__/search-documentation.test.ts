import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The operator-facing contract of search authorization and index freshness
 * lives in the three search plugin READMEs and the release note. These
 * assertions keep the required statements, and the order of the alias
 * conflict repair, from drifting away.
 */
const REPO_ROOT = resolve(__dirname, '../../../..');

const read = (relative: string): string => readFileSync(resolve(REPO_ROOT, relative), 'utf8');
const normalize = (text: string): string => text.replace(/\s+/g, ' ');

const EXTERNAL_SEARCH_SENTENCES = [
  'Totals may overcount or undercount when the index is stale.',
  'Bulk errors are logged and rebuilding continues; completion does not guarantee repair.',
  'Concurrent writes can publish older documents even after strict reindex returns ok: true; rerun the rebuild after writes settle.',
  'Missing read evidence can overcount totals; repair the Page or authorization data, not just the index.',
  'An unset client or a free alias name makes single-document indexing a successful no-op; run the initial rebuild.',
  'Authorization mappings are applied before writes to an existing alias.',
  'Pointer operations wait for strict reindex before removing markers.',
  'SEARCH_INDEX_ALIAS_CONFLICT',
  'A concrete index occupying the alias name is not ready; delete that concrete index, then rebuild.',
];

describe('search documentation contract', () => {
  it('G-1 external-search-readmes: ES / OS 両方の T-4 / T-5 / N-1 / M-2 / I-1 と alias 名占有の修復順序', () => {
    for (const readme of ['packages/plugin-search-elasticsearch/README.md', 'packages/plugin-search-opensearch/README.md']) {
      const text = normalize(read(readme));
      for (const sentence of EXTERNAL_SEARCH_SENTENCES) {
        expect({ readme, sentence, present: text.includes(sentence) }).toEqual({ readme, sentence, present: true });
      }
      const repairStart = text.indexOf('Repairing an alias conflict');
      expect({ readme, repairSection: repairStart >= 0 }).toEqual({ readme, repairSection: true });
      const repair = text.slice(repairStart);
      const deleteAt = repair.indexOf('DELETE /<indexName>-current');
      const rebuildAt = repair.indexOf('crowi-admin rebuild search');
      expect({ readme, deleteAt: deleteAt >= 0, rebuildAt: rebuildAt >= 0 }).toEqual({ readme, deleteAt: true, rebuildAt: true });
      expect({ readme, deleteBeforeRebuild: deleteAt < rebuildAt }).toEqual({ readme, deleteBeforeRebuild: true });
    }
  });

  it('G-1 mongo-search-readme: T-5 の live query の制約・データ修復', () => {
    const text = normalize(read('packages/plugin-search-mongo/README.md'));
    expect(text).toContain('Missing read evidence can overcount totals even with live queries; an administrator must repair the Page or authorization data.');
  });
});

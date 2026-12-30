import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { queryObjects } from 'node:v8';
import { runInThisContext } from 'node:vm';
import { ADMINS, pageRecords, personRecord, planAccess, readyPlan, sealAccessBundle, world } from 'src/test/import-access-fixtures';
import * as computation from './access-computation';
import * as inheritance from './access-inheritance';

// Marks the per-page source values of a computation, so that the ones still reachable can be counted. `queryObjects`
// only sees objects of the realm Node itself runs in, not of jest's, so the class is made there.
const PageSources = runInThisContext('(class PageSources extends Array {})') as ArrayConstructor;

// The exports are replaced by hand: a jest spy would itself keep every value the function returned.
const computeModule = computation as { computePageAccess: typeof computation.computePageAccess };
const placeModule = inheritance as { allocateExplicitImportPolicies: typeof inheritance.allocateExplicitImportPolicies };

describe('the memory held while the pages are computed (AC-22)', () => {
  const compute = computation.computePageAccess;
  const allocate = inheritance.allocateExplicitImportPolicies;
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-retention-'));
  });
  afterAll(async () => {
    computeModule.computePageAccess = compute;
    placeModule.allocateExplicitImportPolicies = allocate;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('drops the computation of a page once its rows, levels and summary are kept', async () => {
    const pages = Array.from({ length: 64 }, (_, i) => ({ id: `p${i}`, policy: { access: { everyone: 'read' as const } } }));
    const dir = path.join(root, 'bundle');
    const bundleDigest = await sealAccessBundle(dir, { records: [personRecord('alice'), ...pageRecords(pages)] });

    computeModule.computePageAccess = (universe, page) => {
      const result = compute(universe, page);
      return { ...result, expected: { ...result.expected, sources: PageSources.from(result.expected.sources) } };
    };
    let retained: number | null = null;
    placeModule.allocateExplicitImportPolicies = (input) => {
      // Placement runs after the last page, while everything the check keeps is still reachable.
      retained = queryObjects(PageSources, { format: 'count' }) as unknown as number;
      return allocate(input);
    };

    readyPlan(await planAccess({ dir, bundleDigest, mappingDir: root, world: world(), access: { steward: ADMINS } }));
    // The engine still holds the last few of a loop, two or three so far; one per page would be 64.
    expect(retained).not.toBeNull();
    expect(retained).toBeLessThan(pages.length / 8);
  }, 30_000);
});

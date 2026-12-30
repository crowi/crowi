import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ADMINS, pageRecords, personRecord, planAccess, readyPlan, sealAccessBundle, world } from 'src/test/import-access-fixtures';
import * as computation from './access-computation';
import * as inheritance from './access-inheritance';

// Every computation carries a buffer of this size, so the buffers left after a collection tell how many are still held.
// A WeakRef would hold its target until the synchronous loop ends, and `queryObjects` takes time in proportion to the
// heap the jest worker brings from earlier files: over 30 s in CI.
const BALLAST_BYTES = 1024 * 1024;

// The exports are replaced by hand: a jest spy would itself keep every value the function returned.
const computeModule = computation as { computePageAccess: typeof computation.computePageAccess };
const placeModule = inheritance as { allocateExplicitImportPolicies: typeof inheritance.allocateExplicitImportPolicies };

describe('the memory held while the pages are computed (AC-22)', () => {
  const compute = computation.computePageAccess;
  const allocate = inheritance.allocateExplicitImportPolicies;
  setFlagsFromString('--expose_gc');
  const collectGarbage = runInNewContext('gc') as () => void;
  const bufferBytes = () => {
    // The first may only finish a collection already under way, which keeps what was made since that began.
    collectGarbage();
    collectGarbage();
    return process.memoryUsage().arrayBuffers;
  };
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
      return { ...result, expected: { ...result.expected, sources: Object.assign([...result.expected.sources], { ballast: new ArrayBuffer(BALLAST_BYTES) }) } };
    };
    const before = bufferBytes();
    let retained: number | null = null;
    placeModule.allocateExplicitImportPolicies = (input) => {
      // Placement runs after the last page, while everything the check keeps is still reachable.
      retained = (bufferBytes() - before) / BALLAST_BYTES;
      return allocate(input);
    };

    readyPlan(await planAccess({ dir, bundleDigest, mappingDir: root, world: world(), access: { steward: ADMINS } }));
    // The engine still holds the last few of a loop, two or three so far; one per page would be 64.
    expect(retained).not.toBeNull();
    expect(retained).toBeLessThan(pages.length / 8);
  }, 30_000);
});

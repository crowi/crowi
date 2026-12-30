import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readManifest } from '@crowi/import-contract';
import { pageRecords, personRecord, sealAccessBundle } from 'src/test/import-access-fixtures';
import { fakeTarget, readerOf, stubProviders, writeMapping } from 'src/test/import-plan-fixtures';
import { openImportRecordIndex } from './import-record-index';
import { createImportWorkingCharge, projectImportSteps } from './import-run-steps';
import { planImportTarget } from './target-plan';

let dir: string;
let plan: Parameters<typeof projectImportSteps>[0];
let bundleDir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-run-steps-'));
  bundleDir = path.join(dir, 'bundle');
  const bundleDigest = await sealAccessBundle(bundleDir, { records: [personRecord('alice'), ...pageRecords([{ id: 'a' }])] });
  const mappingFile = await writeMapping(dir, bundleDigest);
  const result = await planImportTarget({ bundleDir, mappingFile, target: readerOf(fakeTarget()) }, stubProviders());
  if (result.kind !== 'ready') throw new Error(result.kind);
  plan = result.plan;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('the working budget of a session (AC-18)', () => {
  const exceeded = expect.objectContaining({ code: 'import.bound.exceeded', reason: 'limit' });

  it('stops the step projection at its limit', () => {
    expect(() => projectImportSteps(plan, createImportWorkingCharge(64))).toThrow(exceeded);
    expect(projectImportSteps(plan, createImportWorkingCharge()).slots).toHaveLength(plan.steps.length);
  });

  it('stops the record index at its limit', async () => {
    const { manifest, bundleDigest } = await readManifest(bundleDir);
    const bundle = { dir: bundleDir, manifest, bundleDigest };
    await expect(openImportRecordIndex(bundle, createImportWorkingCharge(64))).rejects.toEqual(exceeded);
    await expect(openImportRecordIndex(bundle, createImportWorkingCharge())).resolves.toBeDefined();
  });
});

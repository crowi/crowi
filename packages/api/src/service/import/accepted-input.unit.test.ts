import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as contract from '@crowi/import-contract';
import { bytes, fakeTarget, fixedIds, readerOf, stubProviders, writeMapping } from 'src/test/import-plan-fixtures';

import { baseSpec, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import * as decisions from './plan-decisions';
import { digestImportPlan, writeImportPlan } from './plan-file';
import type { ImportPlan, ImportPlanProviders } from './plan-types';
import { planImportTarget, recheckImportPlan, validateAcceptedImportInput } from './target-plan';

jest.mock('@crowi/import-contract', () => {
  const actual = jest.requireActual<typeof contract>('@crowi/import-contract');
  return { ...actual, validateBundle: jest.fn(actual.validateBundle) };
});
jest.mock('./plan-decisions', () => {
  const actual = jest.requireActual<typeof decisions>('./plan-decisions');
  return { ...actual, loadSourceBundle: jest.fn(actual.loadSourceBundle) };
});

const validateBundle = jest.mocked(contract.validateBundle);
const loadSourceBundle = jest.mocked(decisions.loadSourceBundle);

let root: string;
let bundleDir: string;
let plan: ImportPlan;
let planFile: string;
let planDigest: string;
let serial = 0;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'accepted-input-')));
  bundleDir = path.join(root, 'bundle');
  const { bundleDigest } = await sealSpec(bundleDir, baseSpec());
  const mappingFile = await writeMapping(root, bundleDigest);
  const result = await planImportTarget({ bundleDir, mappingFile, target: readerOf(fakeTarget()) }, stubProviders(), { ids: fixedIds() });
  if (result.kind !== 'ready') throw new Error(result.kind);
  plan = result.plan;
  planFile = path.join(root, 'plan.json');
  ({ planDigest } = await writeImportPlan(plan, planFile, bundleDir, stubProviders()));
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

/** A plan file holding `value`, with its own digest. */
const planFileOf = async (value: ImportPlan) => {
  const file = path.join(root, `variant-${++serial}.json`);
  const content = Buffer.concat([bytes(value), Buffer.from('\n')]);
  await fs.writeFile(file, content);
  return { planFile: file, planDigest: createHash('sha256').update(content).digest('hex') };
};

const validate = (input: { planFile?: string; planDigest?: string; bundleDir?: string; stopSignal?: AbortSignal } = {}, providers = stubProviders()) =>
  validateAcceptedImportInput({ bundleDir, planFile, planDigest, ...input }, providers);

const refused = (reason: string) => ({ code: 'plan-io-invalid', reason });

const snapshot = async (dir: string) => {
  const files = (await fs.readdir(dir, { recursive: true })).map(String).sort();
  return Promise.all(
    files.map(async (name) => {
      const stat = await fs.stat(path.join(dir, name));
      return [name, stat.mtimeMs, stat.isFile() ? contract.sha256Hex(await fs.readFile(path.join(dir, name))) : null];
    }),
  );
};

describe('accepted import input (AC-1)', () => {
  it('returns the plan with its bundle and source, without asking the access check to plan or writing to the bundle', async () => {
    const before = await snapshot(bundleDir);
    const providers = stubProviders();
    const validated = await validate({}, providers);
    expect(validated.plan).toEqual(plan);
    expect(validated.bundle).toMatchObject({ dir: bundleDir, bundleDigest: plan.bundleDigest });
    expect(validated.source.pages.size).toBe(2);
    expect(providers.access.calls).toEqual([]);
    expect(await snapshot(bundleDir)).toEqual(before);
  });

  it('refuses another digest, a changed bundle and permissions the bundle does not settle', async () => {
    await expect(validate({ planDigest: '0'.repeat(64) })).rejects.toMatchObject(refused('digest'));

    const copy = path.join(root, 'changed-bundle');
    await fs.cp(bundleDir, copy, { recursive: true });
    await fs.appendFile(path.join(copy, contract.streamPath('page')), 'x');
    await expect(validate({ bundleDir: copy })).rejects.toMatchObject(refused('bundle'));
    await expect(validate({ bundleDir: path.join(root, 'absent') })).rejects.toMatchObject(refused('bundle'));

    const another = path.join(root, 'another-bundle');
    const spec = baseSpec();
    spec.records = spec.records.map((record) => (record.kind === 'person' ? { ...record, displayName: 'Alice' } : record));
    const sealed = await sealSpec(another, spec);
    expect(sealed.bundleDigest).not.toBe(plan.bundleDigest);
    await expect(contract.validateBundle({ kind: 'sealed', dir: another })).resolves.toMatchObject({
      status: 'valid',
      phase: 'whole',
      bundleDigest: sealed.bundleDigest,
    });
    await expect(validate({ bundleDir: another })).rejects.toMatchObject(refused('bundle'));

    const providers = stubProviders();
    providers.access.verify = () => {
      throw new Error('not settled by the bundle');
    };
    await expect(validate({}, providers)).rejects.toMatchObject(refused('relation'));
  });

  it.each<[string, (accepted: ImportPlan) => ImportPlan]>([
    ['another source', (accepted) => ({ ...accepted, sourceIdentityDigest: '1'.repeat(64) })],
    ['another adapter', (accepted) => ({ ...accepted, adapter: { ...accepted.adapter, version: 'other' } })],
    ['a link left out', (accepted) => ({ ...accepted, links: accepted.links.slice(1) })],
    [
      'an attachment left out without a decision',
      (accepted) => ({
        ...accepted,
        attachments: [],
        preparation: { ...accepted.preparation, attachments: [] },
        steps: accepted.steps.filter((step) => step.kind !== 'attachment.store').map((step, index) => ({ ...step, index })),
      }),
    ],
    [
      'steps in another order',
      (accepted) => {
        const [first, second, ...rest] = accepted.steps;
        return { ...accepted, steps: [{ ...second, index: 0 }, { ...first, index: 1 }, ...rest] };
      },
    ],
  ])('refuses a plan with %s', async (_name, edit) => {
    await expect(validate(await planFileOf(edit(plan)))).rejects.toMatchObject(refused('relation'));
  });

  it('passes an abort on as it is, before and during the checks', async () => {
    const reason = new Error('stopped by the operator');
    await expect(validate({ stopSignal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    const controller = new AbortController();
    validateBundle.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new contract.ImportBundleError('import.bundle.aborted');
    });
    await expect(validate({ stopSignal: controller.signal })).rejects.toBe(reason);
  });
});

describe('re-check with a validated input (AC-2)', () => {
  const recheck = async (providers: ImportPlanProviders, state = fakeTarget(), extra: Partial<Parameters<typeof recheckImportPlan>[0]> = {}) =>
    recheckImportPlan({ bundleDir, plan, expectedDigest: planDigest, target: readerOf(state), providers, ...extra });

  it('answers as without it, asking the providers again but not checking the bundle again', async () => {
    const validatedInput = await validate();
    const changed = fakeTarget();
    changed.facts = { ...changed.facts, gateEpoch: 2 };
    for (const state of [fakeTarget(), changed]) {
      const full = await recheck(stubProviders(), state);
      validateBundle.mockClear();
      loadSourceBundle.mockClear();
      const providers = stubProviders();
      expect(await recheck(providers, state, { plan: validatedInput.plan, validatedInput })).toEqual(full);
      expect(validateBundle).not.toHaveBeenCalled();
      expect(loadSourceBundle).not.toHaveBeenCalled();
      expect([providers.access.calls.length, providers.attachments.calls.length, providers.bodies.calls.length]).toEqual([1, 1, 1]);
    }
  });

  it('refuses the value of another plan or bundle', async () => {
    const validatedInput = await validate();
    const other = { ...plan, rolePrefix: 'other' };
    await expect(recheck(stubProviders(), fakeTarget(), { plan: other, expectedDigest: digestImportPlan(other), validatedInput })).rejects.toMatchObject(
      refused('relation'),
    );
    await expect(recheck(stubProviders(), fakeTarget(), { bundleDir: `${bundleDir}-other`, validatedInput })).rejects.toMatchObject(refused('bundle'));
    await expect(recheck(stubProviders(), fakeTarget(), { expectedDigest: '0'.repeat(64), validatedInput })).rejects.toMatchObject(refused('digest'));
  });
});

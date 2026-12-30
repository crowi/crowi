/**
 * The large case of the import planner, run by hand (jest does not collect it):
 *
 *   pnpm --filter @crowi/api exec tsx --tsconfig tsconfig.json src/test/import-plan-scale.ts
 *
 * A compact source of 20,000 pages, 100,000 revisions and 100,000 links goes through the ordinary prepareImport and
 * seal, the planner with fixture providers, the plan file and the re-check. It prints the time of every stage and the
 * peak memory, then opens a run's step projection and record index over it and records the peak heap from reading the
 * plan on. It removes what it wrote.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type ImportCapabilities,
  type ImportCapability,
  type ImportSink,
  IndexBudget,
  prepareImport,
  readManifest,
  validateBundle,
  validateBundleCandidate,
} from '@crowi/import-contract';
import { parseBodyContributions } from 'src/service/import/body-preparation';
import { openImportRecordIndex } from 'src/service/import/import-record-index';
import { importRunIdentityOf } from 'src/service/import/import-run-bound';
import { createImportWorkingCharge, projectImportSteps } from 'src/service/import/import-run-steps';
import { importTextDigest } from 'src/service/import/plan-allocation';
import { readImportPlan, writeImportPlan } from 'src/service/import/plan-file';
import {
  type AccessContribution,
  type BodyContribution,
  IMPORT_PLAN_LIMITS,
  type ImportPlan,
  type ImportPlanProviders,
  type ImportTargetDraft,
} from 'src/service/import/plan-types';
import { planImportTarget, recheckImportPlan } from 'src/service/import/target-plan';
import { bytes, digestOf, fakeTarget, readerOf, writeMapping } from 'src/test/import-plan-fixtures';
import { z } from 'zod';
import { completePolicy, pageOf, ref, revisionOf } from '../../../import-contract/src/__fixtures__/build-bundles';
import { derivedRef, linksOf } from '../../../import-contract/src/__fixtures__/sources/shared';

const PAGES = 20_000;
const REVISIONS_PER_PAGE = 5;
const TOP_PAGES = 100;
const PEOPLE = 200;
const ROLES = 10;
/** One byte under the default, so that the planner's budget can be told from the other budgets of a run. */
const PLAN_BUDGET = IMPORT_PLAN_LIMITS.planWorkingBytes - 1;

/** What every budget of the planner was charged, however the planner creates it. */
function watchPlanBudget(): () => number {
  const used = new Map<IndexBudget, number>();
  const charge = IndexBudget.prototype.charge;
  IndexBudget.prototype.charge = function (this: IndexBudget, bytes: number) {
    charge.call(this, bytes);
    if ((this as unknown as { limit: number }).limit === PLAN_BUDGET) used.set(this, (used.get(this) ?? 0) + bytes);
  };
  return () => Math.max(0, ...used.values());
}

const CAPABILITIES: ImportCapabilities = {
  pages: { permissions: 'complete', history: 'available' },
  attachments: { permissions: 'complete' },
  consistency: { snapshot: 'point-in-time', basis: ['database snapshot'] },
  checkpoint: 'none',
};

const pageId = (n: number) => `p${n}`;

export type ScaleSize = Readonly<{ pages: number; revisionsPerPage: number; topPages: number; people: number; roles: number }>;

async function send(sink: ImportSink, size: ScaleSize): Promise<void> {
  const people = ['alice', ...Array.from({ length: size.people - 1 }, (_, i) => `user${i}`)];
  for (const id of people) {
    await sink.record({
      kind: 'person',
      ref: ref('person', id),
      displayName: id,
      email: `${id}@example.invalid`,
      username: id,
      missingAttributes: [],
    });
  }
  for (let r = 0; r < size.roles; r++) {
    await sink.record({ kind: 'role', ref: ref('role', `r${r}`), name: `role ${r}`, sourceName: `Role ${r}`, ownership: 'source-static', synthetic: false });
  }
  for (const [i, id] of people.entries()) {
    const role = ref('role', `r${i % size.roles}`);
    const person = ref('person', id);
    await sink.record({ kind: 'roleMembership', ref: derivedRef('roleMembership', [role, person]), role, person });
  }
  for (let n = 0; n < size.pages; n++) {
    const id = pageId(n);
    const top = n < size.topPages;
    const parent = n % size.topPages;
    const page = pageOf(id, top ? null : pageId(parent), 'same-as-page', size.revisionsPerPage - 1);
    await sink.record({ ...page, title: `Page ${n}`, pathCandidate: top ? [`t${n}`] : [`t${parent}`, `c${n}`] });
    for (let ordinal = 0; ordinal < size.revisionsPerPage; ordinal++) {
      const current = ordinal === size.revisionsPerPage - 1;
      const target = (n + ordinal) % size.topPages;
      const revision = revisionOf(id, ordinal, current, `revision ${ordinal} of page ${n}: [go](/t${target})`);
      await sink.record(revision);
      for (const { link } of linksOf(revision, () => ({ type: 'source', candidates: [ref('page', pageId(target))] }))) await sink.record(link);
    }
    await sink.record(completePolicy(ref('page', id)));
  }
}

/** A compact source of the given size: every revision links one of the top pages. */
export const scaleImporter = (size: ScaleSize): ImportCapability => ({
  sourceKind: 'scale',
  adapter: { name: 'scale', version: '1' },
  contractVersions: ['1.0'],
  inputs: ['api'],
  check: async () => ({ source: { instance: 'scale.example.invalid', dataset: 'all' }, capabilities: CAPABILITIES, diagnostics: [] }),
  async read(_request, sink) {
    await send(sink, size);
    return { capabilities: CAPABILITIES, gaps: [], zeroWork: false };
  },
});

/** Strict providers that answer in one pass without converting any body. */
function scaleProviders(): ImportPlanProviders {
  const details = z.strictObject({ provider: z.literal('scale') });
  return {
    access: {
      async plan(input) {
        if (input.mode === 'recheck') return { kind: 'complete', value: structuredClone(input.access) };
        const draft = input.draft;
        const value: AccessContribution = {
          selectedRevisionRefs: draft.revisions.map((revision) => revision.ref),
          syntheticRoles: [],
          syntheticMemberships: [],
          resolvedDecisionIds: [],
          historySelections: draft.pages.flatMap((page) =>
            page.ref === 'helper/root' ? [] : [{ page: page.ref as `page/${string}`, choice: 'all' as const, approval: 'none' as const, diagnosticIds: [] }],
          ),
          accessChanges: [],
          accessBefores: [],
          accessAfters: [],
          explicitPolicies: draft.pages.map((page) => ({ ...page.policySlots[0], bindingCount: 1 })),
          details: { provider: 'scale' },
        };
        return { kind: 'complete', value };
      },
      parse(value) {
        details.parse((value as AccessContribution).details);
        return value as AccessContribution;
      },
      verify() {},
    },
    attachments: {
      plan: async () => ({ kind: 'complete', value: { attachments: [], refused: [] } }),
      parse: (value) => z.array(z.never()).parse(value),
    },
    bodies: {
      async plan(input) {
        const plan: Pick<ImportTargetDraft, 'revisions' | 'links' | 'target'> =
          input.mode === 'plan' ? input.draft : { ...input.accepted, revisions: input.accepted.revisions };
        const backlinkOriginsSha256 = digestOf(bytes(plan.target.originInputs.backlinkOrigins).toString());
        const revisions = plan.revisions.flatMap((revision): BodyContribution[] =>
          revision.selected === true
            ? [
                {
                  ref: revision.ref,
                  bodySha256: revision.sourceBodyDigest,
                  bodyBytes: revision.sourceBodyBytes,
                  metadataWithinBudget: true,
                  metaSha256: importTextDigest(revision.ref),
                  includeLoopback: plan.target.originInputs.loopbackInternal,
                  backlinkOriginsSha256,
                  fragments: [],
                  sourceAddressesKept: 0,
                },
              ]
            : [],
        );
        return { kind: 'complete', value: { revisions, links: plan.links.filter((link) => link.disposition !== 'excluded-revision') } };
      },
      parse: (value) => parseBodyContributions(value),
    },
  };
}

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = process.hrtime.bigint();
  const result = await run();
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  const peak = process.resourceUsage().maxRSS;
  // maxRSS is kilobytes.
  console.log(`${name}: ${seconds.toFixed(1)} s, peak RSS so far ${(peak / 1024 / 1024).toFixed(2)} GiB`);
  return result;
}

/** The largest heap seen since it was started, sampled; a figure for the operator's guidance, not a limit. */
export function watchHeap(): { report: (name: string) => void } {
  let peak = process.memoryUsage().heapUsed;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }, 50);
  timer.unref();
  return {
    report(name) {
      clearInterval(timer);
      console.log(`peak heap ${name}: ${(peak / 1024 / 1024 / 1024).toFixed(2)} GiB`);
    },
  };
}

/** A run's step projection and record index over the whole plan, within the working budget, and its row's fixed size. */
async function checkImportRunScale(dir: string, plan: Readonly<ImportPlan>, planDigest: string): Promise<void> {
  let used = 0;
  const charge = createImportWorkingCharge();
  const counted = (bytes: number) => {
    used += bytes;
    charge(bytes);
  };
  const steps = projectImportSteps(plan, counted);
  assert.equal(steps.slots.length, plan.steps.length);
  const { manifest, bundleDigest } = await readManifest(dir);
  const records = await openImportRecordIndex({ dir, manifest, bundleDigest }, counted);
  for (const revision of plan.revisions) {
    if (revision.selected !== true || revision.ref === 'helper/revision/root') continue;
    assert.ok(await records.revision(revision.ref), revision.ref);
    assert.equal((await records.links(revision.ref)).length, 1);
  }
  assert.ok(used <= IMPORT_PLAN_LIMITS.planWorkingBytes);
  console.log(`run projection and record index: ${(used / 1024 / 1024).toFixed(1)} MiB of the working budget`);
  const row = JSON.stringify(importRunIdentityOf(plan, planDigest, 'scale-build'));
  assert.ok(Buffer.byteLength(row) < 1024, `run row identity: ${row}`);
}

export async function runPlanScaleFixture(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'import-plan-scale-'));
  try {
    const dir = path.join(root, 'bundle');
    const { bundleDigest } = await timed('prepare and seal', () =>
      prepareImport({
        mode: 'new',
        dir,
        importer: scaleImporter({ pages: PAGES, revisionsPerPage: REVISIONS_PER_PAGE, topPages: TOP_PAGES, people: PEOPLE, roles: ROLES }),
        input: { kind: 'api', locator: 'https://scale.example.invalid/' },
        credentials: async () => undefined,
        validateCandidate: validateBundleCandidate,
      }),
    );
    const report = await timed('validate', () => validateBundle({ kind: 'sealed', dir }));
    assert.equal(report.status, 'valid', JSON.stringify(report.issues.slice(0, 5)));

    const target = readerOf(fakeTarget());
    const providers = scaleProviders();
    const mappingFile = await writeMapping(root, bundleDigest);
    const consumed = watchPlanBudget();
    const result = await timed('plan', () => planImportTarget({ bundleDir: dir, mappingFile, target }, providers, { planWorkingBytes: PLAN_BUDGET }));
    if (result.kind !== 'ready') throw new Error(`${result.kind}: ${JSON.stringify('report' in result ? result.report.issues.slice(0, 5) : result)}`);
    const { plan } = result;
    // Every page, revision and link is charged at least one index entry.
    assert.ok(consumed() >= 128 * (PAGES * (2 * REVISIONS_PER_PAGE + 1)) && consumed() <= PLAN_BUDGET, `plan budget consumed: ${consumed()}`);
    console.log(`plan budget: ${(consumed() / 1024 / 1024).toFixed(1)} of ${(PLAN_BUDGET / 1024 / 1024).toFixed(0)} MiB`);
    assert.equal(plan.pages.length, PAGES + 1);
    assert.equal(plan.revisions.length, PAGES * REVISIONS_PER_PAGE + 1);
    assert.equal(plan.links.length, PAGES * REVISIONS_PER_PAGE);
    assert.equal(plan.permissions.value.explicitPolicies.length, PAGES + 1);

    const file = path.join(root, 'plan.json');
    const { planDigest } = await timed('write', () => writeImportPlan(plan, file, dir, providers));
    assert.equal(planDigest, result.report.planDigest);
    console.log(`plan file: ${((await stat(file)).size / 1024 / 1024).toFixed(1)} MiB, ${plan.steps.length} steps, ${plan.decisions.length} decisions`);
    const heap = watchHeap();
    const accepted = await timed('read', () => readImportPlan(file, planDigest, providers));
    const recheck = await timed('re-check', () => recheckImportPlan({ bundleDir: dir, plan: accepted, expectedDigest: planDigest, target, providers }));
    assert.equal(recheck.kind, 'matches', JSON.stringify(recheck));
    await timed('run projection and record index', () => checkImportRunScale(dir, accepted, planDigest));
    heap.report('from reading the plan');
    console.log('ok');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runPlanScaleFixture().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

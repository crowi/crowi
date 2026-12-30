/**
 * The large case of the body provider, run by hand (jest does not collect it):
 *
 *   pnpm --filter @crowi/api exec tsx --expose-gc --tsconfig tsconfig.json src/test/import-plan-bodies-scale.ts [pages] [padding-bytes]
 *
 * A source of `pages` pages (20,000 by default) with 5 revisions each, where some revisions link to a heading of another
 * page, goes through prepareImport and the planner with this provider. It prints the time of the provider's call, the
 * peak RSS during it and the peak heap retained after collection, and removes what it wrote. Running it at different
 * page counts shows the time growing with the revisions; running it at different paddings shows the retained memory not
 * growing with the size of the bodies.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type ImportCapabilities, type ImportCapability, type ImportSink, prepareImport, validateBundleCandidate } from '@crowi/import-contract';
import { bodyProvider } from 'src/service/import/body-provider';
import type { AccessContribution, ImportPlanProviders } from 'src/service/import/plan-types';
import { planImportTarget } from 'src/service/import/target-plan';
import { fakeTarget, readerOf, writeMapping } from 'src/test/import-plan-fixtures';
import { z } from 'zod';
import { completePolicy, pageOf, ref, revisionOf } from '../../../import-contract/src/__fixtures__/build-bundles';
import { linksOf } from '../../../import-contract/src/__fixtures__/sources/shared';

const REVISIONS_PER_PAGE = 5;
const TOP_PAGES = 100;

const CAPABILITIES: ImportCapabilities = {
  pages: { permissions: 'complete', history: 'available' },
  attachments: { permissions: 'complete' },
  consistency: { snapshot: 'point-in-time', basis: ['database snapshot'] },
  checkpoint: 'none',
};

const pageId = (n: number) => `p${n}`;
const address = (n: number) => `/t${n % TOP_PAGES}`;

/** A body without links, so that a larger one costs bytes and little else. */
const filler = (bytes: number) => (bytes === 0 ? '' : `\n\n${'word '.repeat(Math.ceil(bytes / 5)).slice(0, bytes)}\n`);

async function send(sink: ImportSink, pages: number, padding: number): Promise<void> {
  await sink.record({
    kind: 'person',
    ref: ref('person', 'alice'),
    displayName: 'alice',
    email: 'alice@example.invalid',
    username: 'alice',
    missingAttributes: [],
  });
  for (let n = 0; n < pages; n++) {
    const id = pageId(n);
    const top = n < TOP_PAGES;
    const page = pageOf(id, top ? null : pageId(n % TOP_PAGES), 'same-as-page', REVISIONS_PER_PAGE - 1);
    await sink.record({ ...page, title: `Page ${n}`, pathCandidate: top ? [`t${n}`] : [`t${n % TOP_PAGES}`, `c${n}`] });
    for (let ordinal = 0; ordinal < REVISIONS_PER_PAGE; ordinal++) {
      const current = ordinal === REVISIONS_PER_PAGE - 1;
      const target = (n + ordinal) % Math.min(TOP_PAGES, pages);
      // Every top page shows a heading; one revision in five links to it.
      const heading = top ? '## 手順\n\n' : '';
      const fragment = ordinal === 0 ? '#手順' : '';
      const revision = revisionOf(id, ordinal, current, `${heading}revision ${ordinal} of page ${n}: [go](${address(target)}${fragment})${filler(padding)}`);
      await sink.record(revision);
      for (const { link } of linksOf(revision, () => ({ type: 'source', candidates: [ref('page', pageId(target))] }))) await sink.record(link);
    }
    await sink.record(completePolicy(ref('page', id)));
  }
}

const importerOf = (pages: number, padding: number): ImportCapability => ({
  sourceKind: 'scale',
  adapter: { name: 'scale', version: '1' },
  contractVersions: ['1.0'],
  inputs: ['api'],
  check: async () => ({ source: { instance: 'scale.example.invalid', dataset: 'all' }, capabilities: CAPABILITIES, diagnostics: [] }),
  async read(_request, sink) {
    await send(sink, pages, padding);
    return { capabilities: CAPABILITIES, gaps: [], zeroWork: false };
  },
});

type Measure = { seconds: number; peakRss: number; rssBefore: number; heapBefore: number; peakHeap: number };

const MIB = 1024 * 1024;

/** The provider's call, with the peaks of the process while it runs. */
function measured(results: Measure[]): NonNullable<ImportPlanProviders['bodies']> {
  return {
    parse: bodyProvider.parse,
    async plan(input) {
      const gc = (globalThis as { gc?: () => void }).gc;
      const sample = () => {
        gc?.();
        const { rss, heapUsed } = process.memoryUsage();
        measure.peakRss = Math.max(measure.peakRss, rss);
        measure.peakHeap = Math.max(measure.peakHeap, heapUsed);
      };
      gc?.();
      const before = process.memoryUsage();
      const measure: Measure = { seconds: 0, peakRss: before.rss, rssBefore: before.rss, heapBefore: before.heapUsed, peakHeap: before.heapUsed };
      const timer = setInterval(sample, 250);
      const started = process.hrtime.bigint();
      try {
        return await bodyProvider.plan(input);
      } finally {
        measure.seconds = Number(process.hrtime.bigint() - started) / 1e9;
        clearInterval(timer);
        sample();
        results.push(measure);
      }
    },
  };
}

function providersOf(results: Measure[]): ImportPlanProviders {
  const details = z.strictObject({ provider: z.literal('scale') });
  return {
    access: {
      async plan(input) {
        if (input.mode === 'recheck') return { kind: 'complete', value: structuredClone(input.access) };
        const { draft } = input;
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
    bodies: measured(results),
  };
}

export async function runPlanBodiesScaleFixture(pages = 20_000, padding = 0): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bodies-scale-'));
  try {
    const dir = path.join(root, 'bundle');
    const { bundleDigest } = await prepareImport({
      mode: 'new',
      dir,
      importer: importerOf(pages, padding),
      input: { kind: 'api', locator: 'https://scale.example.invalid/' },
      credentials: async () => undefined,
      decisions: [],
      validateCandidate: validateBundleCandidate,
    });
    const mappingFile = await writeMapping(root, bundleDigest);
    const results: Measure[] = [];
    const result = await planImportTarget({ bundleDir: dir, mappingFile, target: readerOf(fakeTarget()) }, providersOf(results));
    assert.equal(result.kind, 'ready', JSON.stringify(result.kind === 'bundle-invalid' ? result.validation.issues : result.report.issues.slice(0, 5)));
    const [{ seconds, peakRss, rssBefore, heapBefore, peakHeap }] = results;
    const revisions = pages * REVISIONS_PER_PAGE;
    console.log(
      JSON.stringify({
        pages,
        revisions,
        padding,
        calls: results.length,
        seconds: Number(seconds.toFixed(1)),
        msPerRevision: Number(((seconds * 1000) / revisions).toFixed(2)),
        rssBeforeMiB: Math.round(rssBefore / MIB),
        peakRssMiB: Math.round(peakRss / MIB),
        // Without --expose-gc the heap also holds what is not collected yet, which says nothing about what is retained.
        retainedHeapMiB: 'gc' in globalThis ? Math.round((peakHeap - heapBefore) / MIB) : null,
        maxProcessRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const [pages, padding] = process.argv.slice(2).map(Number);
  runPlanBodiesScaleFixture(pages || undefined, padding || undefined).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

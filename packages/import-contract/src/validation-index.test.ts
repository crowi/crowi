import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { type BundleSpec, baseSpec, completePolicy, historyAccessNote, pageOf, ref, revisionOf, sealSpec } from './__fixtures__/build-bundles';
import { linksOf, note } from './__fixtures__/sources/shared';
import { validateBundle } from './bundle-validator';
import { type BundleCandidateValidator, BundleWriter } from './bundle-writer';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS, IndexBudget, VALIDATION_INDEX_BUDGET_BYTES } from './limits';
import type { ImportRecord, RevisionRecord } from './schemas';
import { chunks, input, temporaryDirectories } from './test-fixtures';
import { addValidationRecord, createValidationIndex } from './validation-index';
import { createIssueCollector, VALIDATION_REPORT_LIMITS } from './validation-report';

const temporaryDirectory = temporaryDirectories();

async function sealed(change: (spec: BundleSpec) => void = () => {}): Promise<string> {
  const spec = baseSpec();
  change(spec);
  const dir = join(await temporaryDirectory(), 'bundle');
  await sealSpec(dir, spec);
  return dir;
}

async function sealWithValidator(
  spec: BundleSpec,
  validate: BundleCandidateValidator,
): Promise<{ dir: string; writer: BundleWriter; sealing: Promise<unknown> }> {
  const dir = join(await temporaryDirectory(), 'bundle');
  const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
  for (const blob of spec.blobs) await writer.blob(chunks(blob));
  for (const record of spec.records) await writer.record(record);
  return { dir, writer, sealing: writer.seal(spec.completion, validate) };
}

const many = (count: number, build: (i: number) => ImportRecord): ImportRecord[] => Array.from({ length: count }, (_, i) => build(i));

const pad = (i: number) => String(i).padStart(4, '0');

describe('report limits', () => {
  test('issues stop at 200 and the counts are then not complete', async () => {
    const dir = await sealed((s) =>
      s.records.push(...many(250, (i) => note(`failed:${pad(i)}`, { subject: 'other', scope: 'selection', information: 'none', disposition: 'blocking' }))),
    );
    const report = await validateBundle({ kind: 'sealed', dir });
    expect(report).toMatchObject({ status: 'invalid', issueCount: 200, issuesTruncated: true, diagnosticCountsComplete: false });
    expect(report.issues).toHaveLength(VALIDATION_REPORT_LIMITS.issues);
  });

  test('summaries stop at 200, counts and pending decisions do not', async () => {
    const dir = await sealed((s) => {
      s.records.push(
        ...many(250, (i) =>
          note(`loss:${pad(i)}`, {
            code: i % 2 ? 'import.fixture.b' : 'import.fixture.a',
            subject: 'other',
            scope: 'selection',
            information: 'missing',
            disposition: 'requires-decision',
          }),
        ),
        ...many(201, (i) =>
          note(`excluded:${pad(i)}`, {
            subject: 'other',
            scope: 'selection',
            information: 'missing',
            disposition: 'blocking',
            decisionScope: 'extraction-loss',
          }),
        ),
      );
      s.completion.decisions = Array.from({ length: 201 }, (_, i) => ({
        diagnostic: `excluded:${pad(i)}`,
        action: 'exclude-from-selection' as const,
        reason: 'r',
      }));
    });
    const report = await validateBundle({ kind: 'sealed', dir });
    expect(report).toMatchObject({
      status: 'valid',
      diagnosticCountsComplete: true,
      warningCount: 251,
      warningsTruncated: true,
      lossCount: 452,
      lossesTruncated: true,
      requiredDecisionCount: 251,
      acceptedExtractionDecisionCount: 201,
      acceptedExtractionDecisionsTruncated: true,
    });
    expect(report.warnings).toHaveLength(200);
    expect(report.losses).toHaveLength(200);
    expect(report.acceptedExtractionDecisions).toHaveLength(200);
    expect(report.requiredDecisions).toHaveLength(251);
    expect(report.diagnosticCountsByCode).toEqual([
      { code: 'import.fixture.a', count: 125 },
      { code: 'import.fixture.b', count: 125 },
      { code: 'import.fixture.note', count: 202 },
    ]);
  });
});

/** The smallest budget with which `dir` still validates. */
async function minimalBudget(dir: string): Promise<number> {
  let low = 0;
  let high = IMPORT_LIMITS.indexBudgetBytes;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const report = await validateBundle({ kind: 'sealed', dir }, { indexBudgetBytes: middle });
    if (report.status === 'valid') high = middle;
    else low = middle;
  }
  return high;
}

const LINKS = 40;

/** Adds pages whose one revision holds `LINKS` links. */
function addLinkedPages(spec: BundleSpec, count: number): void {
  for (let i = 0; i < count; i++) {
    const id = `l${pad(i)}`;
    const revision: RevisionRecord = revisionOf(id, 0, true, Array.from({ length: LINKS }, (_, n) => `[a](https://example.invalid/${n})`).join(' '));
    spec.records.push(pageOf(id, null), revision, ...linksOf(revision, () => ({ type: 'external' })).map(({ link }) => link));
    spec.records.push(completePolicy(ref('page', id)), historyAccessNote(id));
  }
}

const entryCost = (records: ImportRecord[]): number => {
  const index = createValidationIndex();
  const issues = createIssueCollector(() => {});
  records.forEach((record, line) => addValidationRecord(index, record, line, issues));
  return index.persistentChargedBytes;
};

describe('index budget', () => {
  test('one byte less than needed is reported as such, with nothing partial', async () => {
    const dir = await sealed();
    const needed = await minimalBudget(dir);
    const report = await validateBundle({ kind: 'sealed', dir }, { indexBudgetBytes: needed - 1 });
    expect(report).toMatchObject({
      phase: 'whole',
      status: 'invalid',
      issueCount: 1,
      issuesTruncated: false,
      diagnosticCountsComplete: false,
      diagnosticCountsByCode: [],
      requiredDecisions: [],
      requiredDecisionCount: 0,
      warnings: [],
      losses: [],
      blobCount: 1,
    });
    expect(report.issues[0]).toMatchObject({ code: 'import.bound.exceeded', context: { field: 'indexBudgetBytes', limit: needed - 1 } });
    expect(report.capabilities).not.toBeNull();
    await expect(validateBundle({ kind: 'sealed', dir }, { indexBudgetBytes: 0 })).resolves.toMatchObject({ status: 'invalid' });
  });

  test('an over-budget candidate is not sealed', async () => {
    const { dir, writer, sealing } = await sealWithValidator(baseSpec(), async (candidate) => {
      const report = await validateBundle({ kind: 'candidate', ...candidate }, { indexBudgetBytes: 1000 });
      const [issue] = report.issues;
      if (issue) throw new ImportBundleError(issue.code, issue.context);
    });
    await expect(sealing).rejects.toMatchObject({ code: 'import.bound.exceeded' });
    await writer.abort();
    expect(await readdir(dir)).not.toContain('manifest.json');
  });

  test('pending decisions that do not fit make the bundle uncheckable', async () => {
    const small = await minimalBudget(await sealed());
    const dir = await sealed((s) =>
      s.records.push(
        ...many(50, (i) => note(`loss:${pad(i)}`, { subject: 'other', scope: 'selection', information: 'missing', disposition: 'requires-decision' })),
      ),
    );
    const report = await validateBundle({ kind: 'sealed', dir }, { indexBudgetBytes: small + 1000 });
    expect(report.issues.map((issue) => issue.code)).toEqual(['import.bound.exceeded']);
    expect(report.requiredDecisions).toEqual([]);
  });

  test('link groups share the remaining budget one revision at a time', async () => {
    const two = await minimalBudget(await sealed((s) => addLinkedPages(s, 2)));
    const ten = await minimalBudget(await sealed((s) => addLinkedPages(s, 10)));
    const oneGroup = await minimalBudget(await sealed((s) => addLinkedPages(s, 1)));
    const perPage = (ten - two) / 8;
    // A kept group would cost more per page than its 40 links of strings alone.
    expect(perPage).toBeLessThan(LINKS * 500);
    expect(oneGroup).toBeGreaterThan(LINKS * 500);
  });

  test('what the index keeps grows with the number of records, not faster', () => {
    const records = (pages: number) =>
      Array.from({ length: pages }, (_, i) => {
        const id = `p${pad(i)}`;
        return [
          pageOf(id, null),
          revisionOf(id, 0, false, 'x'.repeat(10_000)),
          revisionOf(id, 1, true, 'y'),
          completePolicy(ref('page', id)),
          historyAccessNote(id),
        ];
      }).flat() as ImportRecord[];
    const base = entryCost(records(0));
    const thousand = entryCost(records(1000)) - base;
    const fourThousand = entryCost(records(4000)) - base;
    expect(fourThousand).toBe(thousand * 4);
    // Bodies are not kept: a page with its records costs far less than its 10 kB body.
    expect(thousand / 1000).toBeLessThan(10_000);
    expect(fourThousand).toBeLessThan(IMPORT_LIMITS.indexBudgetBytes);
  });
});

describe('cancel', () => {
  test('an abort at any boundary rejects, and never becomes a report', async () => {
    const dir = await sealed((s) => addLinkedPages(s, 3));
    let reads = 0;
    let abortAt = Number.POSITIVE_INFINITY;
    const signal = {
      get aborted() {
        reads += 1;
        return reads >= abortAt;
      },
    } as AbortSignal;

    await expect(validateBundle({ kind: 'sealed', dir, signal })).resolves.toMatchObject({ status: 'valid' });
    const total = reads;
    expect(total).toBeGreaterThan(50);
    for (let n = 1; n <= total; n += 1) {
      reads = 0;
      abortAt = n;
      await expect(validateBundle({ kind: 'sealed', dir, signal })).rejects.toMatchObject({ code: 'import.bundle.aborted' });
    }
  });

  test('an abort while a candidate is validated leaves it unsealed', async () => {
    let reads = 0;
    const signal = {
      get aborted() {
        reads += 1;
        return reads >= 20;
      },
    } as AbortSignal;
    const { dir, writer, sealing } = await sealWithValidator(baseSpec(), async (candidate) => {
      await validateBundle({ kind: 'candidate', ...candidate, signal });
    });
    await expect(sealing).rejects.toMatchObject({ code: 'import.bundle.aborted' });
    expect(reads).toBe(20);
    await writer.abort();
    expect(await readdir(dir)).not.toContain('manifest.json');
  });
});

describe('the default budget', () => {
  /**
   * A valid bundle whose index charge is above the writer's 64 MiB, kept small on disk: every past revision repeats the
   * same 4,000 short principals, and each occurrence is charged several times its bytes.
   */
  function addLongHistory(spec: BundleSpec): void {
    const people = Array.from({ length: 4000 }, (_, i) => pad(i));
    spec.records.push(
      ...people.map((id) => ({
        kind: 'person' as const,
        ref: ref('person', id),
        displayName: 'x',
        email: 'x@example.invalid',
        username: id,
        missingAttributes: [],
      })),
    );
    const principals = people.map((id) => ({ principal: 'person' as const, ref: ref('person', id), level: 'read' as const }));
    const access = { everyone: 'read' as const, anonymous: 'none' as const, linkClaimant: 'none' as const, principals };
    const revisions = 45;
    spec.records.push(pageOf('long', null, 'unknown', revisions - 1));
    for (let i = 0; i < revisions; i++) {
      const current = i === revisions - 1;
      spec.records.push({
        ...revisionOf('long', i, current, 'b'),
        historicalAccess: current ? null : { coverage: 'complete', expectedAccess: access, evidence: ['recorded'] },
      });
    }
    spec.records.push(completePolicy(ref('page', 'long')), historyAccessNote('long'));
  }

  test('a bundle over 64 MiB of index passes as a candidate and as a sealed bundle', async () => {
    const spec = baseSpec();
    addLongHistory(spec);
    let candidateStatus: string | undefined;
    const { dir, sealing } = await sealWithValidator(spec, async (candidate) => {
      candidateStatus = (await validateBundle({ kind: 'candidate', ...candidate })).status;
    });
    await sealing;
    expect(candidateStatus).toBe('valid');
    await expect(validateBundle({ kind: 'sealed', dir })).resolves.toMatchObject({ status: 'valid' });
    const report = await validateBundle({ kind: 'sealed', dir }, { indexBudgetBytes: IMPORT_LIMITS.indexBudgetBytes });
    expect(report.issues.map((issue) => issue.code)).toEqual(['import.bound.exceeded']);
  });

  test('is 512 MiB, reported as such when exceeded, and leaves the limits a writer and a plugin see at 64 MiB', async () => {
    expect(createValidationIndex().limits.indexBudgetBytes).toBe(512 * 1024 * 1024);
    expect(IMPORT_LIMITS.indexBudgetBytes).toBe(64 * 1024 * 1024);
    const dir = await sealed();
    const charge = IndexBudget.prototype.charge;
    const spy = jest.spyOn(IndexBudget.prototype, 'charge').mockImplementation(function (this: IndexBudget, bytes: number) {
      if ((this as unknown as { limit: number }).limit === VALIDATION_INDEX_BUDGET_BYTES) throw new ImportBundleError('import.bound.exceeded');
      charge.call(this, bytes);
    });
    const report = await validateBundle({ kind: 'sealed', dir }).finally(() => spy.mockRestore());
    expect(report.issues).toMatchObject([{ code: 'import.bound.exceeded', context: { field: 'indexBudgetBytes', limit: VALIDATION_INDEX_BUDGET_BYTES } }]);
  });
});

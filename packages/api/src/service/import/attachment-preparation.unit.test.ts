import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type BundleRef,
  type ImportDiagnostic,
  type ImportRecord,
  type LinkEvidence,
  type LinkRecord,
  type RevisionRecord,
  readManifest,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
} from '@crowi/import-contract';
import { bytes, digestOf, type FakeTarget, fakeTarget, fixedIds, hex, readerOf, stubAccess, stubBodies, writeMapping } from 'src/test/import-plan-fixtures';
import { type BundleSpec, completePolicy, pageOf, readers, ref, revisionOf, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { linksOf, note } from '../../../../import-contract/src/__fixtures__/sources/shared';
import { parseAttachmentContributions, planImportAttachments, refuseImportAttachment } from './attachment-preparation';
import { type BodyLinkInput, type PlannedBodyTarget, prepareImportedRevision } from './body-preparation';
import { digestImportPlan, readImportPlan, writeImportPlan } from './plan-file';
import { formatImportPlanReport } from './plan-report';
import type { ImportMappingFile, ImportPlan, ImportPlanProviders, ImportPlanReport, PlanDecision, PlanResult, SelectedRevisionPlan } from './plan-types';
import { planImportTarget, recheckImportPlan } from './target-plan';

/** The upload limit of the fake target in these tests. */
const LIMIT = 10;
const EVIL = 'application/x-evil';

type FileSpec = Readonly<{ id: string; page: 'p1' | 'p2'; content: string; name: string; declared?: string | null; author?: null }>;

/** `bad` is refused for its type, `big` for its size, `both` for both. `edge` and `empty` are taken. */
const FILES: readonly FileSpec[] = [
  { id: 'bad', page: 'p1', content: 'same', name: 'a.txt', declared: EVIL },
  { id: 'big', page: 'p1', content: 'x'.repeat(LIMIT + 1), name: 'b.png' },
  { id: 'both', page: 'p2', content: 'y'.repeat(LIMIT + 2), name: 'c.bin', declared: EVIL },
  { id: 'edge', page: 'p2', content: 'z'.repeat(LIMIT), name: 'd.png' },
  { id: 'empty', page: 'p2', content: '', name: 'e.txt' },
  { id: 'twin', page: 'p1', content: 'same', name: 'f.txt' },
];
const REFUSED = ['attachment/bad', 'attachment/big', 'attachment/both'];
const KEPT = ['attachment/edge', 'attachment/empty', 'attachment/twin'];

type SpecOptions = Readonly<{ files?: readonly FileSpec[]; links?: boolean; fragment?: boolean }>;

const answer = (address: string): LinkEvidence => {
  const [base] = address.split('#');
  if (base === '/p2') return { type: 'source', candidates: [ref('page', 'p2')] };
  return { type: 'source', candidates: [ref('attachment', base.slice(1))] };
};

const withLinks = (revision: RevisionRecord): ImportRecord[] => {
  const links = linksOf(revision, answer).sort((a, b) => a.link.location.start - b.link.location.start);
  return [revision, ...links.map(({ link }) => link), ...links.flatMap(({ diagnostic }) => (diagnostic ? [diagnostic] : []))];
};

function specOf({ files = FILES, links = true, fragment = false }: SpecOptions): BundleSpec {
  const alice = ref('person', 'alice');
  const heading = fragment ? '#page=2' : '';
  const old = links ? 'old [s](/big)' : 'old';
  const current = links ? `[two](/p2) [a](/bad${heading}) ![pic](/big) [kept](/twin) [ref][d]\n\n[d]: /bad` : 'one';
  const second = links ? `[f](/bad${heading})` : 'two';
  return {
    blobs: [...new Set(files.map((file) => file.content))],
    completion: {
      finishedAt: '2026-01-01T01:00:00.000Z',
      capabilities: {
        pages: { permissions: 'complete', history: 'available' },
        attachments: { permissions: 'complete' },
        consistency: { snapshot: 'point-in-time', basis: ['database snapshot'] },
        checkpoint: 'none',
      },
      gaps: [],
      decisions: [],
      zeroWork: false,
    },
    records: [
      { kind: 'person', ref: alice, displayName: 'alice', email: 'alice@example.invalid', username: 'alice', missingAttributes: [] },
      pageOf('p1', null, 'same-as-page', 1),
      ...withLinks(revisionOf('p1', 0, false, old)),
      ...withLinks(revisionOf('p1', 1, true, current)),
      pageOf('p2', 'p1', 'same-as-page'),
      ...withLinks(revisionOf('p2', 0, true, second)),
      completePolicy(ref('page', 'p1')),
      completePolicy(ref('page', 'p2')),
      ...files.flatMap((file): ImportRecord[] => [
        {
          kind: 'attachment',
          ref: ref('attachment', file.id),
          page: ref('page', file.page),
          author: file.author === null ? null : alice,
          filename: file.name,
          declaredMime: file.declared ?? null,
          size: Buffer.byteLength(file.content),
          sha256: sha256Hex(Buffer.from(file.content)),
          accessCoverage: 'complete',
          accessEvidence: ['recorded'],
        },
        completePolicy(ref('attachment', file.id)),
      ]),
      ...files.flatMap((file) =>
        file.author === null
          ? [
              note(`author:${file.id}`, {
                subject: 'other',
                scope: 'entity',
                information: 'missing',
                disposition: 'requires-decision',
                sourceRef: ref('attachment', file.id),
              }),
            ]
          : [],
      ),
    ],
  };
}

type Bundle = { dir: string; bundleDigest: string };

let root: string;
let serial = 0;
const fresh = (name: string) => path.join(root, `${name}-${++serial}`);

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-preparation-')));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const bundles = new Map<string, Promise<Bundle>>();
const bundleOf = (options: SpecOptions = {}): Promise<Bundle> => {
  const key = JSON.stringify(options);
  let bundle = bundles.get(key);
  if (!bundle) {
    const dir = fresh('bundle');
    bundle = sealSpec(dir, specOf(options)).then(({ bundleDigest }) => ({ dir, bundleDigest }));
    bundles.set(key, bundle);
  }
  return bundle;
};

const targetOf = (maxBytes = LIMIT): FakeTarget => {
  const state = fakeTarget();
  state.facts = { ...state.facts, upload: { ...state.facts.upload, maxBytes } };
  return state;
};

const providersOf = (access = stubAccess()): ImportPlanProviders => ({
  access,
  attachments: { plan: planImportAttachments, parse: parseAttachmentContributions },
  bodies: stubBodies(),
});

const LEAVE_OUT: Partial<ImportMappingFile> = { accept: { refusedFiles: 'leave-out' } };

async function planOf(bundle: Bundle, mapping: Partial<ImportMappingFile> = {}, providers = providersOf(), target = readerOf(targetOf())): Promise<PlanResult> {
  const mappingFile = await writeMapping(root, bundle.bundleDigest, mapping);
  return planImportTarget({ bundleDir: bundle.dir, mappingFile, target }, providers, { ids: fixedIds() });
}

const reportOf = (result: PlanResult): ImportPlanReport => {
  if (result.kind === 'bundle-invalid') throw new Error(JSON.stringify(result.validation.issues));
  return result.report;
};

const readyOf = (result: PlanResult): ImportPlan => {
  if (result.kind !== 'ready') throw new Error(`${result.kind}: ${JSON.stringify(reportOf(result).issues)}`);
  return result.plan;
};

const recheckOf = (bundle: Bundle, plan: ImportPlan, target = targetOf()) =>
  recheckImportPlan({
    bundleDir: bundle.dir,
    plan,
    expectedDigest: digestImportPlan(plan),
    target: readerOf(target),
    providers: providersOf(),
  });

const changedFields = async (bundle: Bundle, plan: ImportPlan, target?: FakeTarget) => {
  const result = await recheckOf(bundle, plan, target);
  return result.kind === 'matches' ? [] : result.report.issues.map((issue) => issue.field);
};

const writeOf = (bundle: Bundle, plan: ImportPlan) => writeImportPlan(plan, fresh('plan'), bundle.dir, providersOf());

/** A correct plan is written, read back and re-checked without a difference. */
async function expectAccepted(bundle: Bundle, plan: ImportPlan, target?: FakeTarget) {
  const file = fresh('plan');
  const { planDigest } = await writeImportPlan(plan, file, bundle.dir, providersOf());
  expect(await readImportPlan(file, planDigest, providersOf())).toEqual(plan);
  expect(await recheckOf(bundle, plan, target)).toEqual({ kind: 'matches' });
}

async function recordsOf<K extends StreamKind>(dir: string, kind: K) {
  const { manifest } = await readManifest(dir);
  const out = [];
  for await (const record of readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as never)) out.push(record);
  return out as Extract<ImportRecord, { kind: K }>[];
}

// ---------------------------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------------------------

const BUNDLE_DIGEST = digestOf('bundle');
const verdict = (file: { name: string; declared?: string | null; size: number }) =>
  refuseImportAttachment(
    BUNDLE_DIGEST,
    { ref: ref('attachment', 'x'), page: ref('page', 'p1'), filename: file.name, declaredMime: file.declared ?? null, size: file.size, sha256: digestOf('x') },
    LIMIT,
  );

describe('attachment provider: judging one record (AC-1)', () => {
  it.each([
    ['a declared type', { name: 'a.bin', declared: 'image/png', size: 1 }, null],
    ['a type filled from the extension', { name: 'a.png', size: 1 }, null],
    ['exactly the limit', { name: 'a.png', size: LIMIT }, null],
    ['zero bytes', { name: 'a.png', size: 0 }, null],
    ['one byte over', { name: 'a.png', size: LIMIT + 1 }, ['too-large']],
    ['a refused type', { name: 'a.png', declared: EVIL, size: 1 }, ['disallowed-mime']],
    ['both', { name: 'a.png', declared: EVIL, size: LIMIT + 1 }, ['disallowed-mime', 'too-large']],
  ])('judges %s', (_name, file, reasons) => {
    expect(verdict(file)?.reasons ?? null).toEqual(reasons);
  });

  it('binds the scope digest to the evidence of the refusal', () => {
    const small = verdict({ name: 'a.png', size: LIMIT + 1 });
    expect(small?.scopeDigest).not.toBe(verdict({ name: 'a.png', size: LIMIT + 2 })?.scopeDigest);
    expect(small).toMatchObject({ ref: 'attachment/x', pageRef: 'page/p1', size: LIMIT + 1, maxBytes: LIMIT });
  });

  it('returns the taken and refused records in ref order, with a fallback name for an unusable one', async () => {
    const bundle = await bundleOf({ files: [...FILES, { id: 'ctl', page: 'p1', content: 'c', name: 'a\u0001.png' }], links: false });
    const { manifest } = await readManifest(bundle.dir);
    const input = {
      mode: 'plan' as const,
      draft: { target: { upload: { maxBytes: LIMIT } } },
      bundle: { dir: bundle.dir, manifest, bundleDigest: bundle.bundleDigest },
    } as unknown as Parameters<typeof planImportAttachments>[0];
    const result = await planImportAttachments(input);
    if (result.kind !== 'complete') throw new Error('incomplete');
    const { attachments, refused } = result.value;
    expect(attachments.map((item) => item.ref)).toEqual(['attachment/ctl', ...KEPT]);
    expect(refused.map((item) => item.ref)).toEqual(REFUSED);
    expect(attachments[0].fileName).toMatch(/^attachment-[0-9a-f]{16}$/);
    expect(attachments[1]).toMatchObject({ effectiveMime: 'image/png', size: LIMIT, fileName: 'd.png', originalName: 'd.png' });
    expect(attachments[2]).toMatchObject({ effectiveMime: 'text/plain', size: 0 });
  });
});

describe('attachment provider: parsing its answer (AC-2)', () => {
  const good = { ref: 'attachment/a', effectiveMime: 'image/png', size: 1, sha256: digestOf('a'), fileName: 'a.png', originalName: 'a.png' };

  it('takes a good list', () => {
    expect(parseAttachmentContributions([good])).toEqual([good]);
  });

  it.each([
    ['an unknown field', [{ ...good, extra: 1 }]],
    ['a type that is not allowed', [{ ...good, effectiveMime: EVIL }]],
    ['a repeated ref', [good, good]],
    ['names that differ', [{ ...good, originalName: 'b.png' }]],
    ['empty names', [{ ...good, fileName: '', originalName: '' }]],
  ])('refuses %s', (_name, value) => {
    expect(() => parseAttachmentContributions(value)).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

describe('attachment exclusion: without a decision (AC-3)', () => {
  it('does not complete, and lists every refused file and only the accept field', async () => {
    const result = await planOf(await bundleOf());
    const report = reportOf(result);
    expect(result.kind).toBe('decisions-missing');
    expect(report.state).toBe('decisions-missing');
    expect(report.issues.map(({ code, decisionKind, reason, refs, observed, limit }) => [code, decisionKind, reason, refs, observed, limit])).toEqual([
      ['decision-missing', 'refusedFiles', 'disallowed-mime', ['attachment/bad'], 4, LIMIT],
      ['decision-missing', 'refusedFiles', 'too-large', ['attachment/big'], LIMIT + 1, LIMIT],
      ['decision-missing', 'refusedFiles', 'disallowed-mime', ['attachment/both'], LIMIT + 2, LIMIT],
      ['decision-missing', 'refusedFiles', 'too-large', ['attachment/both'], LIMIT + 2, LIMIT],
    ]);
    expect(report.refusedAttachments?.map(({ ref: file, accepted, reasons }) => [file, accepted, reasons])).toEqual([
      ['attachment/bad', false, ['disallowed-mime']],
      ['attachment/big', false, ['too-large']],
      ['attachment/both', false, ['disallowed-mime', 'too-large']],
    ]);
    expect(report.counts).toMatchObject({ attachments: FILES.length, targetOriginalBlobBytes: null });
    const text = formatImportPlanReport(report, 'ja');
    expect(text).toContain('"accept": {"refusedFiles":"leave-out"}');
    expect(text).toContain('保存できない添付 3 件');
    expect(text).not.toContain('"except"');
  });
});

describe('attachment exclusion: with leave-out (AC-4, AC-6)', () => {
  it('completes with a decision and a report entry for each, and nothing else', async () => {
    const bundle = await bundleOf();
    const result = await planOf(bundle, LEAVE_OUT);
    const plan = readyOf(result);
    expect(plan.decisions.filter((decision) => decision.subject === 'attachment').map(({ id, action }) => [id, action])).toEqual(
      REFUSED.map((file) => [`attachment:${file}:leave-out`, 'leave-out']),
    );
    expect(plan.attachments.map((attachment) => attachment.ref)).toEqual(KEPT);
    expect(plan.preparation.attachments.map((attachment) => attachment.ref)).toEqual(KEPT);
    expect(
      plan.steps
        .filter((step) => step.kind === 'attachment.store')
        .map((step) => step.ref)
        .sort(),
    ).toEqual(KEPT);
    expect(plan.counts).toMatchObject({ attachments: KEPT.length, targetOriginalBlobBytes: LIMIT + 0 + 4 });
    expect(reportOf(result).refusedAttachments?.every((file) => file.accepted)).toBe(true);
    expect(reportOf(result).losses.filter((loss) => loss.kind === 'unresolvedLinks')).toEqual([]);
    await expectAccepted(bundle, plan);
  });

  it('keeps the access rows of a file left out as they are', async () => {
    const access = () =>
      stubAccess({
        edit: (value) => ({
          ...value,
          accessChanges: [
            ...value.accessChanges,
            {
              subject: 'attachment/big',
              page: 'page/p1',
              action: 'replace-attachment-access',
              diagnosticIds: [],
              before: readers(),
              after: { everyone: 'read', anonymous: 'none', linkClaimant: 'none', principals: [] },
              targetPolicyId: hex(0xaaa),
            },
          ],
        }),
      });
    const bundle = await bundleOf();
    const without = reportOf(await planOf(bundle, {}, providersOf(access())));
    const accepted = await planOf(bundle, LEAVE_OUT, providersOf(access()));
    expect(reportOf(accepted).accessChanges).toEqual(without.accessChanges);
    const plan = readyOf(accepted);
    expect(plan.permissions.value.accessChanges.map((change) => change.subject)).toContain('attachment/big');
    await expectAccepted(bundle, plan);
  });

  it('completes with everything left out', async () => {
    const bundle = await bundleOf({ files: FILES.filter((file) => REFUSED.includes(`attachment/${file.id}`)), links: false });
    const plan = readyOf(await planOf(bundle, LEAVE_OUT));
    expect(plan.attachments).toEqual([]);
    expect(plan.counts.attachments).toBe(0);
    await expectAccepted(bundle, plan);
  });

  it('completes with nothing to leave out, at the limit and at zero bytes', async () => {
    const bundle = await bundleOf({ files: FILES.filter((file) => KEPT.includes(`attachment/${file.id}`)), links: false });
    const result = await planOf(bundle);
    const plan = readyOf(result);
    expect(plan.attachments.map((attachment) => attachment.ref)).toEqual(KEPT);
    expect(plan.decisions.some((decision) => decision.subject === 'attachment')).toBe(false);
    expect(reportOf(result)).not.toHaveProperty('refusedAttachments');
    for (const language of ['ja', 'en'] as const) expect(formatImportPlanReport(reportOf(result), language)).not.toContain('leave');
    await expectAccepted(bundle, plan);
  });
});

/** The text each selected revision of a plan would publish. */
async function bodiesOf(bundle: Bundle, plan: ImportPlan): Promise<Map<string, string>> {
  const revisions = new Map((await recordsOf(bundle.dir, 'revision')).map((record) => [record.ref as string, record]));
  const links = new Map((await recordsOf(bundle.dir, 'link')).map((record) => [record.ref as string, record]));
  const diagnostics = (await recordsOf(bundle.dir, 'diagnostic')) as ImportDiagnostic[];
  const { manifest } = await readManifest(bundle.dir);
  const pages = new Map(plan.pages.map((page) => [page.ref, page]));
  const attachmentIds = new Map(plan.attachments.map((attachment) => [attachment.ref as string, attachment.attachmentId]));
  const targetFor = (record: LinkRecord, inert: boolean): PlannedBodyTarget => {
    if (inert) return { kind: 'inert' };
    const target = (record.classification as { ref: string }).ref;
    if (target.startsWith('page/')) return { kind: 'page', ref: target as BundleRef<'page'>, path: pages.get(target as never)?.path as string, fragment: null };
    return { kind: 'attachment', ref: target as BundleRef<'attachment'>, attachmentId: attachmentIds.get(target) as string };
  };
  const out = new Map<string, string>();
  for (const revision of plan.revisions) {
    if (!revision.selected) continue;
    const own: BodyLinkInput[] = plan.links
      .filter((link) => link.revision === revision.ref && link.disposition !== 'excluded-revision')
      .map((link) => {
        const record = links.get(link.ref) as LinkRecord;
        return { record, plan: link, target: targetFor(record, link.disposition === 'inert') };
      });
    const result = await prepareImportedRevision({
      source: manifest.source,
      bundleDigest: plan.bundleDigest,
      revision: revisions.get(revision.ref) ?? null,
      revisionPlan: revision as SelectedRevisionPlan,
      pagePath: pages.get(revision.pageRef)?.path as string,
      links: own,
      diagnostics,
      decisions: plan.decisions,
      targetOrigins: plan.target.origins,
      backlinkOrigins: plan.target.originInputs.backlinkOrigins,
      includeLoopback: plan.target.originInputs.loopbackInternal,
      sourceAddressText: plan.sourceAddressText,
    });
    if (result.kind !== 'prepared') throw new Error(result.issue.code);
    out.set(revision.ref, result.revision.body);
  }
  return out;
}

describe('attachment exclusion: the links to a file left out (AC-5)', () => {
  const linkDecisions = (plan: ImportPlan) => plan.decisions.filter((decision) => decision.subject === 'link');

  it('turns links, images and definitions into text in every selected revision, without asking about headings', async () => {
    const bundle = await bundleOf({ fragment: true });
    const plan = readyOf(await planOf(bundle, LEAVE_OUT));
    const bodies = await bodiesOf(bundle, plan);
    const current = bodies.get('revision/p1-1') as string;
    for (const body of bodies.values()) expect(body).not.toMatch(/\(\/(?:bad|big)|\]:\s*\/bad|<!|attachment\/(?:bad|big)/);
    expect(current).toContain('pic');
    expect(current).not.toContain('![');
    // The link to a file that is stored stays a link.
    expect(current).toMatch(/\[kept\]\([^)]+\)/);
    expect(bodies.get('revision/p1-0')).not.toContain('](');
    const toLeftOut = plan.links.filter((link) => link.targetRef !== null && REFUSED.includes(link.targetRef));
    expect(toLeftOut.every((link) => link.disposition === 'inert')).toBe(true);
    expect(
      linkDecisions(plan)
        .map((decision) => decision.ref)
        .sort(),
    ).toEqual(toLeftOut.map((link) => link.ref).sort());
    await expectAccepted(bundle, plan);
  });

  it('keeps the original characters of a revision imported as it is, with one decision for each of its links', async () => {
    const bundle = await bundleOf();
    const plan = readyOf(await planOf(bundle, { ...LEAVE_OUT, except: [{ ref: 'revision/p1-1', action: 'original' }] }));
    expect((await bodiesOf(bundle, plan)).get('revision/p1-1')).toContain('![pic](/big)');
    const refs = linkDecisions(plan).map((decision) => decision.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(plan.links.filter((link) => link.revision === 'revision/p1-1').every((link) => refs.includes(link.ref))).toBe(true);
    await expectAccepted(bundle, plan);
  });
});

// ---------------------------------------------------------------------------------------------
// Write, read and re-check
// ---------------------------------------------------------------------------------------------

const withoutRow = (plan: ImportPlan, id: string): ImportPlan => ({ ...plan, decisions: plan.decisions.filter((decision) => decision.id !== id) });
const editRow = (plan: ImportPlan, id: string, edit: Partial<PlanDecision>): ImportPlan => ({
  ...plan,
  decisions: plan.decisions.map((decision) => (decision.id === id ? { ...decision, ...edit } : decision)),
});
const ROW = 'attachment:attachment/big:leave-out';

/** A plan whose files are exactly `refs`, made by planning with a limit that takes them, which shares all else. */
const refusedKept = async (bundle: Bundle): Promise<ImportPlan> => {
  const all = readyOf(await planOf(bundle, { accept: { refusedFiles: 'leave-out' } }, providersOf(), readerOf(targetOf(1000))));
  return { ...all, target: { ...all.target, upload: { ...all.target.upload, maxBytes: LIMIT } } };
};

/** A plan that leaves out a file its own limit takes. */
const takenLeftOut = async (bundle: Bundle): Promise<ImportPlan> => {
  const strict = readyOf(await planOf(bundle, LEAVE_OUT, providersOf(), readerOf(targetOf(LIMIT - 1))));
  return { ...strict, target: { ...strict.target, upload: { ...strict.target.upload, maxBytes: LIMIT } } };
};

describe('attachment exclusion: the write and the re-check (AC-7)', () => {
  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf();
    plan = readyOf(await planOf(bundle, LEAVE_OUT));
  });

  /** A plan the comparison with the bundle refuses, on write and on re-check. */
  const rejected = async (changed: ImportPlan) => {
    await expect(writeOf(bundle, changed)).rejects.toMatchObject({ code: 'plan-io-invalid' });
    expect(await changedFields(bundle, changed)).not.toEqual([]);
  };
  /** A plan that already contradicts itself, which the codec refuses before anything is compared. */
  const malformed = async (changed: ImportPlan, field: string) => {
    for (const attempt of [writeOf(bundle, changed), recheckOf(bundle, changed)]) await expect(attempt).rejects.toMatchObject({ context: { field } });
    const file = fresh('plan');
    await fs.writeFile(file, Buffer.concat([bytes(changed), Buffer.from('\n')]));
    await expect(readImportPlan(file, digestImportPlan(changed), providersOf())).rejects.toMatchObject({ context: { field } });
  };

  it('refuses a missing, a changed and an extra exclusion row', async () => {
    await rejected(withoutRow(plan, ROW));
    await rejected(editRow(plan, ROW, { scopeDigest: digestOf('other') }));
    const extra = plan.decisions.find((decision) => decision.id === ROW) as PlanDecision;
    await malformed(
      { ...plan, decisions: [...plan.decisions, { ...extra, id: 'attachment:attachment/edge:leave-out', ref: 'attachment/edge' }] },
      'attachments',
    );
    await rejected({ ...plan, decisions: [...plan.decisions, { ...extra, id: 'attachment:attachment/none:leave-out', ref: 'attachment/none' }] });
  });

  it('refuses a row carrying the digest of another reason', async () => {
    const other = verdict({ name: 'b.png', declared: EVIL, size: LIMIT + 1 })?.scopeDigest as string;
    await rejected(editRow(plan, ROW, { scopeDigest: other }));
  });

  it('refuses a refused file still stored and a taken file left out', async () => {
    await rejected(await refusedKept(bundle));
    await rejected(await takenLeftOut(bundle));
  });

  it('refuses a link to a file left out that stays rewritten, and a file both stored and left out', async () => {
    const link = plan.links.find((candidate) => candidate.targetRef === 'attachment/big' && candidate.disposition === 'inert');
    await malformed({ ...plan, links: plan.links.map((each) => (each === link ? { ...each, disposition: 'rewrite' } : each)) }, 'links.disposition');
    const [kept] = plan.attachments;
    await malformed({ ...plan, attachments: [...plan.attachments, { ...kept, ref: 'attachment/big', attachmentId: hex(0xfff) }] }, 'attachments');
  });

  it('accepts a left-out file without an author, and a heading link to one', async () => {
    const files = FILES.map((file): FileSpec => (file.id === 'big' ? { ...file, author: null } : file));
    const authorless = await bundleOf({ files, fragment: true });
    for (const missingAuthors of ['person/alice', 'missing-person'] as const) {
      const accept = { refusedFiles: 'leave-out' as const, missingAuthors };
      await expectAccepted(authorless, readyOf(await planOf(authorless, { accept })));
    }
  });
});

describe('attachment exclusion: the re-check against the current target (AC-8, AC-10)', () => {
  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf();
    plan = readyOf(await planOf(bundle, LEAVE_OUT));
  });

  it('matches an unchanged target', async () => {
    expect(await recheckOf(bundle, plan)).toEqual({ kind: 'matches' });
  });

  it('stops when the upload limit or the allowed types change', async () => {
    expect(await changedFields(bundle, plan, targetOf(LIMIT + 100))).toContain('upload');
    expect(await changedFields(bundle, plan, targetOf(LIMIT - 1))).toContain('upload');
    const state = targetOf();
    state.facts = { ...state.facts, upload: { ...state.facts.upload, allowedMime: ['image/png'] } };
    expect(await changedFields(bundle, plan, state)).toContain('upload');
  });

  it('names the decisions and the files for a swapped digest, and the decisions for a missing row', async () => {
    const swapped = await changedFields(bundle, editRow(plan, ROW, { scopeDigest: digestOf('other') }));
    expect(swapped).toEqual(expect.arrayContaining(['decisions', 'attachments']));
    expect(await changedFields(bundle, withoutRow(plan, ROW))).toContain('decisions');
  });

  it('plans and re-checks through the read methods of the target only', async () => {
    const reader = readerOf(targetOf());
    const calls = new Set<string>();
    const spy = new Proxy(reader, {
      get: (target, key: string) => {
        calls.add(key);
        return Reflect.get(target, key);
      },
    });
    const readOnly = readyOf(await planOf(bundle, LEAVE_OUT, providersOf(), spy));
    await recheckImportPlan({ bundleDir: bundle.dir, plan: readOnly, expectedDigest: digestImportPlan(readOnly), target: spy, providers: providersOf() });
    for (const method of calls) expect(method).toMatch(/^(?:read|scan|check|normalize|isCreatable|decode)/);
  });
});

// ---------------------------------------------------------------------------------------------
// Report text
// ---------------------------------------------------------------------------------------------

describe('attachment exclusion: report text (AC-9)', () => {
  const files = (accepted: boolean, count: number): NonNullable<ImportPlanReport['refusedAttachments']> =>
    Array.from({ length: count }, (_, i) => ({
      ref: ref('attachment', `f${i}`),
      pageRef: ref('page', 'p1'),
      fileName: i === 0 ? 'a\u0007.png' : `n${i}.png`,
      reasons: ['disallowed-mime' as const, 'too-large' as const],
      size: 20,
      maxBytes: LIMIT,
      page: { kind: 'page' as const, ref: ref('page', 'p1'), path: '/imported/p1', title: 'p1', name: null },
      accepted,
    }));

  const report = (refused: NonNullable<ImportPlanReport['refusedAttachments']>): ImportPlanReport => ({
    state: 'permissions-pending',
    issues: [],
    complete: true,
    counts: {
      source: {} as never,
      peopleCreate: null,
      peopleMap: null,
      rolesCreate: null,
      rolesMap: null,
      membershipAdd: null,
      membershipAlready: null,
      pageOrdinary: null,
      pagePortal: null,
      helperPages: null,
      revisionsSelected: null,
      revisionsExcluded: null,
      attachments: null,
      explicitPolicies: null,
      steps: null,
      sourceBodyBytes: null,
      selectedSourceBodyBytes: null,
      preparedBodyBytes: null,
      uniqueBundleBlobBytes: null,
      targetOriginalBlobBytes: null,
    },
    prefix: '/imported',
    origins: [],
    names: [],
    existingRoleUses: [],
    accessChanges: [],
    accessBefores: [],
    accessAfters: [],
    decisions: [],
    losses: [],
    emailMatches: [],
    planDigest: null,
    linkItems: [],
    pages: [],
    refusedAttachments: refused,
  });

  it.each([
    ['ja', false, '保存できない添付 22 件:', '形式が許可されていない、上限より大きい、20 B、上限 10 B', 'ほか 2 件は機械可読報告にあります。'],
    [
      'en',
      false,
      '22 attachments cannot be stored:',
      'type not allowed, over the upload limit, 20 B, limit 10 B',
      '2 more are in the machine-readable report.',
    ],
  ] as const)('lists %s refusals that wait for a decision', (language, accepted, head, line, rest) => {
    const text = formatImportPlanReport(report(files(accepted, 22)), language);
    expect(text).toContain(head);
    expect(text).toContain(line);
    expect(text).toContain(rest);
    expect(text).toContain('a\\u0007.png');
    expect(text).not.toContain('n20.png');
    expect(text).not.toContain('leave-out');
  });

  it.each([
    ['ja', '保存できない添付 1 件は取り込みません:', '元の文章のまま取り込むバージョンは元の文字のまま'],
    ['en', '1 attachment cannot be stored and will not be imported:', 'revisions imported with their original text keep their original characters'],
  ] as const)('says %s what leaving out means', (language, head, meaning) => {
    const text = formatImportPlanReport(report(files(true, 1)), language);
    expect(text).toContain(head);
    expect(text).toContain(meaning);
  });

  it('keeps the plan digest last in a ready report, and words the refusals in an unusable one', async () => {
    const bundle = await bundleOf();
    const ready = reportOf(await planOf(bundle, LEAVE_OUT));
    expect(formatImportPlanReport(ready, 'en').split('\n').at(-1)).toBe(`Plan SHA-256: ${ready.planDigest}`);
    const state = targetOf();
    state.facts = { ...state.facts, storage: null };
    const unusable = reportOf(await planOf(bundle, {}, providersOf(), readerOf(state)));
    expect(unusable.state).toBe('target-unusable');
    const text = formatImportPlanReport(unusable, 'ja');
    expect(text).toContain('\n直すこと\n');
    expect(text).toContain('上限より大きい');
    expect(text).toContain('"refusedFiles": "leave-out" で、その添付を取り込みません');
    expect(text).not.toContain('"accept":');
    expect(text).not.toContain('"except"');
  });
});

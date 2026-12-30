import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type BundleRef, encodeBundleRef, type ImportRecord, type LinkEvidence, sha256Hex } from '@crowi/import-contract';
import { MAX_ROLES_PER_USER } from 'src/models/user-authorization-state';
import {
  type AccessOptions,
  bytes,
  digestOf,
  EXECUTION_AT,
  type FakeTarget,
  fakeTarget,
  fixedIds,
  hex,
  ORIGIN,
  packAccessValues,
  type RichAccessContribution,
  readerOf,
  SYNTHETIC_ROLE,
  stubAccess,
  stubAttachments,
  stubBodies,
  stubProviders,
  writeMapping,
} from 'src/test/import-plan-fixtures';
import {
  BLOB,
  type BundleSpec,
  buildApiStyleBundle,
  buildFileStyleBundle,
  completePolicy,
  historyAccessNote,
  pageOf,
  readers,
  ref,
  revisionOf,
  sealSpec,
} from '../../../../import-contract/src/__fixtures__/build-bundles';
import { derivedRef, linksOf, note } from '../../../../import-contract/src/__fixtures__/sources/shared';
import { buildImportSteps, collectAllocatedIdentities, sortByRef } from './plan-allocation';
import { digestImportPlan, ImportPlanError, readImportPlan, writeImportPlan } from './plan-file';
import { formatImportPlanReport } from './plan-report';
import {
  type AccessContribution,
  computePlanDecisionScopeDigest,
  type ImportMappingFile,
  type ImportPlan,
  type ImportPlanProviders,
  type ImportPlanReport,
  type PlanDecision,
  type PlanIssue,
  type PlanResult,
} from './plan-types';
import { type ImportPlanOptions, linkItemText, planImportTarget, recheckImportPlan } from './target-plan';

type Bundle = { dir: string; bundleDigest: string };

let root: string;
let serial = 0;
const freshDir = (name: string) => path.join(root, `${name}-${++serial}`);

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'target-plan-')));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Bundle specs
// ---------------------------------------------------------------------------------------------

const PAGES: Record<string, BundleRef<'page'>> = { '/p1': ref('page', 'p1'), '/p2': ref('page', 'p2') };
const answer = (address: string): LinkEvidence => {
  const [base] = address.split('#');
  if (PAGES[base]) return { type: 'source', candidates: [PAGES[base]] };
  if (base === '/f1') return { type: 'source', candidates: [ref('attachment', 'f1')] };
  if (base.startsWith('https://')) return { type: 'external' };
  return { type: 'source', candidates: [] };
};

/** A revision with the link records and diagnostics its body calls for. */
const withLinks = (revision: ReturnType<typeof revisionOf>): ImportRecord[] => {
  const links = linksOf(revision, answer).sort((a, b) => a.link.location.start - b.link.location.start);
  return [revision, ...links.map(({ link }) => link), ...links.flatMap(({ diagnostic }) => (diagnostic ? [diagnostic] : []))];
};

type SpecOptions = Readonly<{
  p1Old?: string;
  p1?: string;
  p2?: string;
  p1History?: 'same-as-page' | 'unknown';
  /** The access of the past revision of p1 was not recorded. */
  p1OldAccess?: 'unrecorded';
  p2History?: 'same-as-page' | 'unknown';
  records?: ImportRecord[];
  author?: { p1Old?: null; p1?: null };
  p2Creator?: null;
  p2ParentMissing?: boolean;
  /** The missing parent of p2 is reported as a conversion loss as well. */
  p2ParentLoss?: true;
  historyGap?: string[];
  /** The same records, with every stream but revisions and links written backwards. */
  reversed?: true;
}>;

const PARENT_LOSS = 'conversion:parent-p2';
const authorNote = (subject: BundleRef<'page' | 'revision' | 'attachment'>) =>
  note(`author:${subject}`, { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: subject });

/** Two pages (one with a past revision), an attachment, a Role and complete access. */
function specOf(options: SpecOptions = {}): BundleSpec {
  const role = ref('role', 'r1');
  const alice = ref('person', 'alice');
  const bob = ref('person', 'bob');
  const p1Old = revisionOf('p1', 0, false, options.p1Old ?? '[two](/p2) old', options.author?.p1Old === null ? null : 'alice');
  if (options.p1OldAccess) p1Old.historicalAccess = { coverage: 'absent', expectedAccess: null, evidence: ['recorded'] };
  const p1 = revisionOf('p1', 1, true, options.p1 ?? '[two](/p2) [web](https://example.invalid/)', options.author?.p1 === null ? null : 'alice');
  const people: ImportRecord[] = [
    { kind: 'person', ref: alice, displayName: 'alice', email: 'alice.sentinel@example.invalid', username: 'alice', missingAttributes: [] },
    { kind: 'person', ref: bob, displayName: 'bob', email: 'bob@example.invalid', username: 'bob', missingAttributes: [] },
  ];
  const page2 = pageOf('p2', options.p2ParentMissing || options.p2ParentLoss ? null : 'p1', options.p2History ?? 'unknown');
  const parentMissing = options.p2ParentMissing || options.p2ParentLoss;
  Object.assign(page2, {
    ...(options.p2Creator === null && { creator: null }),
    ...(parentMissing && { parentMissing: true }),
  });
  const records: ImportRecord[] = [
    ...people,
    { kind: 'role', ref: role, name: 'r', sourceName: 'R', ownership: 'source-static', synthetic: false },
    { kind: 'roleMembership', ref: derivedRef('roleMembership', [role, alice]), role, person: alice },
    pageOf('p1', null, options.p1History ?? 'same-as-page', 1),
    ...(options.p1History === 'unknown' ? [historyAccessNote('p1')] : []),
    ...withLinks(options.historyGap ? { ...p1Old, historyGap: options.historyGap } : p1Old),
    ...withLinks(p1),
    page2,
    ...withLinks(revisionOf('p2', 0, true, options.p2 ?? 'two')),
    completePolicy(ref('page', 'p1')),
    completePolicy(ref('page', 'p2')),
    {
      kind: 'attachment',
      ref: ref('attachment', 'f1'),
      page: ref('page', 'p1'),
      author: alice,
      filename: 'f.bin',
      declaredMime: null,
      size: Buffer.byteLength(BLOB),
      sha256: digestOf(BLOB),
      accessCoverage: 'complete',
      accessEvidence: ['recorded'],
    },
    completePolicy(ref('attachment', 'f1')),
    ...(options.p2History === 'same-as-page' ? [] : [historyAccessNote('p2')]),
    // One diagnostic stands for a missing creator and a missing parent of the same page.
    ...(options.p2Creator === null || options.p2ParentMissing ? [authorNote(ref('page', 'p2'))] : []),
    ...(options.p2ParentLoss
      ? [
          note(PARENT_LOSS, {
            subject: 'other',
            scope: 'entity',
            information: 'missing',
            disposition: 'requires-decision',
            sourceRef: ref('page', 'p2'),
            conversion: { kind: 'lost', policy: 'p' },
          }),
        ]
      : []),
    ...(options.author?.p1Old === null ? [authorNote(ref('revision', 'p1-0'))] : []),
    ...(options.author?.p1 === null ? [authorNote(ref('revision', 'p1-1'))] : []),
    ...(options.records ?? []),
  ];
  // A revision and its links keep their order in the stream; the rest may come in any order.
  const ordered = (record: ImportRecord) => record.kind === 'revision' || record.kind === 'link';
  const reordered = [...records.filter((record) => !ordered(record)).reverse(), ...records.filter(ordered)];
  return {
    blobs: [BLOB],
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
    records: options.reversed ? reordered : records,
  };
}

/** What the sealed policy of the fixtures records. */
const readersBefore = () => readers();

const bundles = new Map<string, Promise<Bundle>>();
const bundleOf = (options: SpecOptions = {}): Promise<Bundle> => {
  const key = JSON.stringify(options);
  let bundle = bundles.get(key);
  if (!bundle) {
    const dir = freshDir('bundle');
    bundle = sealSpec(dir, specOf(options)).then(({ bundleDigest }) => ({ dir, bundleDigest }));
    bundles.set(key, bundle);
  }
  return bundle;
};

// ---------------------------------------------------------------------------------------------
// Running the planner
// ---------------------------------------------------------------------------------------------

type PlanArgs = {
  mapping?: Partial<ImportMappingFile>;
  state?: FakeTarget;
  providers?: ImportPlanProviders;
  access?: AccessOptions;
  options?: ImportPlanOptions;
  signal?: AbortSignal;
};

async function planOf(bundle: Bundle, args: PlanArgs = {}): Promise<PlanResult> {
  const mappingFile = await writeMapping(root, bundle.bundleDigest, args.mapping);
  return planImportTarget(
    { bundleDir: bundle.dir, mappingFile, target: readerOf(args.state ?? fakeTarget()), signal: args.signal },
    args.providers ?? stubProviders(args.access),
    { ids: fixedIds(), ...args.options },
  );
}

const reportOf = (result: PlanResult): ImportPlanReport => {
  if (result.kind === 'bundle-invalid') throw new Error(JSON.stringify(result.validation.issues));
  return result.report;
};
const issuesOf = (result: PlanResult) => reportOf(result).issues;
const readyOf = (result: PlanResult): ImportPlan => {
  if (result.kind !== 'ready') throw new Error(`${result.kind}: ${JSON.stringify(reportOf(result).issues)}`);
  return result.plan;
};
const pick = (issues: readonly PlanIssue[]) => issues.map(({ code, reason, field }) => ({ code, ...(reason && { reason }), ...(field && { field }) }));

// ---------------------------------------------------------------------------------------------
// C2
// ---------------------------------------------------------------------------------------------

describe('target plan: decisions (AC-5)', () => {
  const unresolved = '[x](/x)\n';
  let many: Bundle;
  beforeAll(async () => {
    many = await bundleOf({ p1: unresolved.repeat(28), p2: '' });
  });

  const decidedLinks = { unresolvedLinks: 'text' as const, emptyBodies: 'note' as const };

  it('lists every undecided link and accepts them by kind', async () => {
    const pending = await planOf(many);
    expect(pending.kind).toBe('decisions-missing');
    const issues = issuesOf(pending);
    expect(issues.filter((issue) => issue.code === 'link-decision-missing' && issue.decisionKind === 'unresolvedLinks')).toHaveLength(28);
    expect(issues.filter((issue) => issue.code === 'empty-body-decision')).toHaveLength(1);
    expect(reportOf(pending).linkItems).toHaveLength(28);

    const plan = readyOf(await planOf(many, { mapping: { accept: decidedLinks } }));
    expect(plan.decisions.filter((decision) => decision.action === 'inert-link')).toHaveLength(28);
    expect(plan.links.filter((link) => link.revision === 'revision/p1-1').every((link) => link.disposition === 'inert')).toBe(true);
  });

  it('keeps one link pending with an exception, and refuses an exception that decides nothing', async () => {
    const pending = await planOf(many);
    const [first] = issuesOf(pending)
      .filter((issue) => issue.decisionKind === 'unresolvedLinks')
      .flatMap((issue) => issue.refs)
      .sort();
    const stopped = await planOf(many, { mapping: { accept: decidedLinks, except: [{ ref: first, action: 'stop' }] } });
    expect(issuesOf(stopped)).toEqual([expect.objectContaining({ code: 'link-decision-missing', reason: 'stopped', refs: [first] })]);

    const diagnosticId = issuesOf(pending).find((issue) => issue.decisionKind === 'unresolvedLinks')?.diagnosticId as string;
    const byDiagnostic = readyOf(
      await planOf(many, { mapping: { accept: { emptyBodies: 'note' }, except: [{ diagnostic: diagnosticId, action: 'text' }] } }).then(async (result) => {
        expect(result.kind).toBe('decisions-missing');
        return planOf(many, { mapping: { accept: decidedLinks, except: [{ diagnostic: diagnosticId, action: 'text' }] } });
      }),
    );
    expect(byDiagnostic.decisions.filter((decision) => decision.action === 'inert-link')).toHaveLength(28);

    const unused = await planOf(many, { mapping: { accept: decidedLinks, except: [{ ref: 'page/p2', action: 'keep' }] } });
    expect(unused.kind).toBe('decisions-missing');
    expect(pick(issuesOf(unused))).toEqual([{ code: 'decision-invalid', reason: 'unused', field: 'except.0' }]);
    const accessOnly = await planOf(many, { mapping: { accept: decidedLinks, except: [{ diagnostic: 'history-access:p2', action: 'accept' }] } });
    expect(pick(issuesOf(accessOnly))).toContainEqual({ code: 'decision-invalid', reason: 'access-only', field: 'except.0' });
    const duplicate = await planOf(many, {
      mapping: {
        accept: decidedLinks,
        except: [
          { ref: first, action: 'text' },
          { ref: first, action: 'stop' },
        ],
      },
    });
    expect(pick(issuesOf(duplicate))).toContainEqual({ code: 'decision-invalid', reason: 'duplicate', field: 'except.1' });
  });

  it('settles a missing author and parent only with their own decisions', async () => {
    const bundle = await bundleOf({ p2ParentMissing: true, p2Creator: null, p2History: 'same-as-page' });
    const pending = await planOf(bundle);
    expect(issuesOf(pending).map((issue) => issue.code)).toEqual(expect.arrayContaining(['author-missing', 'decision-missing']));
    const blanket = await planOf(bundle, { mapping: { accept: { conversionLosses: 'accept', omittedData: 'accept' } } });
    expect(issuesOf(blanket).map((issue) => issue.code)).toEqual(expect.arrayContaining(['author-missing', 'decision-missing']));

    const rooted = readyOf(await planOf(bundle, { mapping: { accept: { missingParents: 'root', missingAuthors: 'missing-person' } } }));
    expect(rooted.decisions.map((decision) => [decision.subject, decision.action])).toEqual(
      expect.arrayContaining([
        ['diagnostic', 'accept-missing-parent'],
        ['author', 'missing-person'],
      ]),
    );
    expect(rooted.people.map((entry) => entry.ref)).toContain('helper/person/missing-author');
    const excepted = readyOf(
      await planOf(bundle, {
        mapping: {
          except: [
            { ref: 'page/p2', action: 'root' },
            { ref: 'page/p2', action: 'person/bob' },
          ],
        },
      }),
    );
    expect(excepted.decisions.map((decision) => decision.action)).toEqual(expect.arrayContaining(['accept-missing-parent', 'map-person']));
    const kept = readyOf(await planOf(bundle, { mapping: { accept: { missingParents: 'preserve-path', missingAuthors: 'missing-person' } } }));
    expect(kept.decisions.map((decision) => decision.action)).toContain('accept-preserve-path');
  });

  it('asks for two decisions about a missing parent that is also a loss, and shows both exceptions', async () => {
    const bundle = await bundleOf({ p2ParentLoss: true });
    const root = { ref: 'page/p2', action: 'root' } as const;
    const loss = { diagnostic: PARENT_LOSS, action: 'accept' } as const;
    const both = `"except": [${JSON.stringify(root)},${JSON.stringify(loss)}]`;
    const decisions = (result: PlanResult) => issuesOf(result).map((issue) => issue.decisionKind);

    const pending = await planOf(bundle);
    expect(decisions(pending).sort()).toEqual(['conversionLosses', 'missingParents']);
    expect(formatImportPlanReport(reportOf(pending), 'ja')).toContain(both);
    expect(formatImportPlanReport(reportOf(pending), 'en')).toContain(both);
    expect(decisions(await planOf(bundle, { mapping: { except: [root] } }))).toEqual(['conversionLosses']);
    expect(decisions(await planOf(bundle, { mapping: { except: [loss] } }))).toEqual(['missingParents']);
    expect(decisions(await planOf(bundle, { mapping: { accept: { missingParents: 'root' } } }))).toEqual(['conversionLosses']);

    const plan = readyOf(await planOf(bundle, { mapping: { except: [root, loss] } }));
    expect(plan.decisions.filter((decision) => decision.subject === 'diagnostic').map((decision) => decision.id)).toEqual(
      expect.arrayContaining(['diagnostic:page/p2:accept-missing-parent', PARENT_LOSS]),
    );
  });

  it('keeps the helper person only while something imported is written by it', async () => {
    const bundle = await bundleOf({ author: { p1Old: null } });
    const all = await planOf(bundle);
    expect(issuesOf(all)).toContainEqual(expect.objectContaining({ code: 'author-missing', refs: ['revision/p1-0'] }));
    const accepted = readyOf(await planOf(bundle, { mapping: { accept: { missingAuthors: 'missing-person' } } }));
    expect(accepted.people.map((entry) => entry.ref)).toContain('helper/person/missing-author');
    const excluded = readyOf(await planOf(bundle, { access: { choice: (page) => (page === 'page/p1' ? 'current-only' : 'all') } }));
    expect(excluded.people.map((entry) => entry.ref)).not.toContain('helper/person/missing-author');
    expect(excluded.decisions.filter((decision) => decision.subject === 'author')).toEqual([]);
  });

  it('requires a helper author for the helper page', async () => {
    const result = await planOf(await bundleOf(), { mapping: { helperAuthor: undefined } });
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'helper-author-missing' }));
  });

  it('records the decisions already accepted at extraction', async () => {
    const dir = freshDir('api');
    await fs.mkdir(dir);
    const built = await buildApiStyleBundle(dir);
    const result = await planOf(
      { dir: built.dir, bundleDigest: built.bundleDigest },
      {
        mapping: {
          helperAuthor: 'person/alice',
          accept: {
            unresolvedLinks: 'text',
            lostFragments: 'drop',
            missingAuthors: 'missing-person',
            conversionLosses: 'accept',
            omittedData: 'accept',
            sourceAddresses: 'keep',
          },
        },
      },
    );
    const plan = readyOf(result);
    expect(plan.decisions.filter((decision) => decision.subject === 'extraction')).toEqual([
      expect.objectContaining({ action: 'accept-conversion-loss', ref: 'attachment/a2' }),
    ]);
  });

  it('excludes the diagnostics of a past revision by the current-only approval, but keeps a history gap', async () => {
    const loss = note('macro:p1-0', {
      subject: 'body-conversion',
      scope: 'entity',
      information: 'transformed',
      disposition: 'requires-decision',
      sourceRef: ref('revision', 'p1-0'),
      sourceLocation: 'sentinel-location',
      conversion: { kind: 'static', policy: 'sentinel-policy' },
    });
    const gap = note('gap:p1-0', {
      subject: 'other',
      scope: 'entity',
      information: 'missing',
      disposition: 'requires-decision',
      sourceRef: ref('revision', 'p1-0'),
    });
    const bundle = await bundleOf({ p1History: 'unknown', p1Old: '[x](/x)', author: { p1Old: null }, records: [loss, gap], historyGap: ['gap:p1-0'] });
    const all = await planOf(bundle);
    expect(all.kind).toBe('decisions-missing');

    const currentOnly: AccessOptions = { choice: (page) => (page === 'page/p1' ? 'current-only' : 'all') };
    const withoutGap = await planOf(bundle, { access: currentOnly });
    expect(issuesOf(withoutGap).map((issue) => issue.diagnosticId)).toEqual(['gap:p1-0']);

    const plan = readyOf(await planOf(bundle, { access: currentOnly, mapping: { accept: { conversionLosses: 'accept' } } }));
    const excluded = plan.decisions.filter((decision) => decision.action === 'exclude-revision');
    expect(excluded.map((decision) => decision.historyPage)).toEqual(excluded.map(() => 'page/p1'));
    expect(excluded.map((decision) => decision.id).sort()).toEqual(
      expect.arrayContaining(['macro:p1-0', 'author:revision/p1-0', expect.stringMatching(/^link:/)]),
    );
    expect(plan.decisions.find((decision) => decision.id === 'gap:p1-0')).toMatchObject({ action: 'accept-loss' });
    expect(plan.links.find((link) => link.revision === 'revision/p1-0')?.disposition).toBe('excluded-revision');
  });

  it('refuses an exception naming two diagnostics of one revision, or none', async () => {
    const lossOf = (id: string) =>
      note(id, {
        subject: 'body-conversion',
        scope: 'entity',
        information: 'transformed',
        disposition: 'requires-decision',
        sourceRef: ref('revision', 'p1-1'),
        sourceLocation: id,
        conversion: { kind: 'static', policy: 'p' },
      });
    const bundle = await bundleOf({ records: [lossOf('loss-a'), lossOf('loss-b')] });
    const ambiguous = await planOf(bundle, { mapping: { except: [{ ref: 'revision/p1-1', action: 'accept' }] } });
    expect(pick(issuesOf(ambiguous))).toContainEqual({ code: 'decision-invalid', reason: 'ambiguous', field: 'except.0' });
    const stop = await planOf(bundle, { mapping: { except: [{ ref: 'revision/p1-1', action: 'stop' }] } });
    expect(pick(issuesOf(stop))).toContainEqual({ code: 'decision-invalid', reason: 'ambiguous', field: 'except.0' });
    const named = readyOf(
      await planOf(bundle, {
        mapping: {
          except: [
            { diagnostic: 'loss-a', action: 'accept' },
            { diagnostic: 'loss-b', action: 'accept' },
          ],
        },
      }),
    );
    expect(named.decisions.filter((decision) => decision.action === 'accept-static')).toHaveLength(2);
  });

  it('refuses root beside preserve-path, and original on something else than a revision', async () => {
    const bundle = await bundleOf();
    await expect(
      planOf(bundle, { mapping: { accept: { missingParents: 'preserve-path' }, except: [{ ref: 'page/p2', action: 'root' }] } }),
    ).rejects.toMatchObject({ code: 'mapping-invalid' });
    const wrong = await planOf(bundle, { mapping: { except: [{ ref: 'page/p1', action: 'original' }] } });
    expect(pick(issuesOf(wrong))).toEqual([{ code: 'mapping-ref-invalid', reason: 'ref', field: 'except.0.ref' }]);
  });

  it('keeps the original text of one revision only where it is allowed', async () => {
    const bundle = await bundleOf({ p1: '[two](/p2) [x](/x)' });
    const original = readyOf(await planOf(bundle, { mapping: { except: [{ ref: 'revision/p1-1', action: 'original' }] } }));
    expect(original.decisions.map((decision) => decision.subject)).toContain('original-body');
    expect(original.links.filter((link) => link.revision === 'revision/p1-1').map((link) => link.disposition)).toEqual(['inert', 'inert']);
    expect(original.decisions.filter((decision) => decision.action === 'inert-link')).toHaveLength(2);

    const link = original.links.find((entry) => entry.revision === 'revision/p1-1')?.ref as BundleRef<'link'>;
    for (const action of ['text', 'drop'] as const) {
      const result = await planOf(bundle, {
        mapping: {
          except: [
            { ref: 'revision/p1-1', action: 'original' },
            { ref: link, action },
          ],
        },
      });
      expect(pick(issuesOf(result))).toContainEqual({ code: 'decision-invalid', reason: 'original', field: 'except.1' });
    }
    const kept = await planOf(bundle, {
      mapping: {
        except: [
          { ref: 'revision/p1-1', action: 'original' },
          { ref: 'revision/p1-1', action: 'keep' },
        ],
      },
    });
    expect(pick(issuesOf(kept))).toContainEqual({ code: 'decision-invalid', reason: 'original', field: 'except.1' });
    const excluded = await planOf(bundle, {
      access: { choice: (page) => (page === 'page/p1' ? 'current-only' : 'all') },
      mapping: { except: [{ ref: 'revision/p1-0', action: 'original' }] },
    });
    expect(pick(issuesOf(excluded))).toContainEqual({ code: 'decision-invalid', reason: 'original', field: 'except.0' });
    const empty = await planOf(await bundleOf({ p2: '' }), { mapping: { except: [{ ref: 'revision/p2-0', action: 'original' }] } });
    expect(pick(issuesOf(empty))).toContainEqual({ code: 'decision-invalid', reason: 'original', field: 'except.0' });
  });
});

// ---------------------------------------------------------------------------------------------
// C8: provider results
// ---------------------------------------------------------------------------------------------

/** One person added to a synthetic Role, one explicit policy and one excluded past revision. */
const RICH: AccessOptions = {
  synthetic: 'person/alice',
  explicit: ['page/p1'],
  choice: (page) => (page === 'page/p1' ? 'current-only' : 'all'),
};

describe('target plan: provider results (AC-18, AC-19)', () => {
  let bundle: Bundle;
  beforeAll(async () => {
    bundle = await bundleOf();
  });

  const planWithAccess = (edit: (value: RichAccessContribution) => RichAccessContribution, options: AccessOptions = RICH) =>
    planOf(bundle, { access: { ...options, edit: (value) => edit(structuredClone(value)) } });

  it('completes with every list correct, keeping the synthetic Role and membership ids through the second pass', async () => {
    const access = stubAccess(RICH);
    const plan = readyOf(await planOf(bundle, { providers: { ...stubProviders(), access } }));
    expect(access.calls).toHaveLength(2);
    const [first, second] = access.calls as Extract<(typeof access.calls)[number], { mode: 'plan' }>[];
    expect(first.draft.links).toEqual([]);
    expect(second.draft.roles.map((role) => role.ref)).toContain(SYNTHETIC_ROLE);
    expect(plan.roles.map((role) => role.ref)).toContain(SYNTHETIC_ROLE);
    const sameRole = (draft: typeof first.draft) => draft.roles.find((role) => role.ref === 'role/r1');
    expect(sameRole(second.draft)).toEqual(sameRole(first.draft));
    const aliceRole = (draft: typeof first.draft) => draft.memberships.find((entry) => entry.roleRefs.includes('role/r1'))?.step.operationId;
    expect(aliceRole(second.draft)).toBe(aliceRole(first.draft));
    expect(plan.revisions.find((revision) => revision.ref === 'revision/p1-0')).toMatchObject({ selected: false });
    expect(plan.permissions.value.accessChanges.map((change) => change.action)).toEqual(['expose-history']);
    expect(plan.permissions.value.explicitPolicies).toHaveLength(1);
    expect(plan.preparation.attachments).toHaveLength(1);
    expect(plan.preparation.revisions.map((revision) => revision.ref)).toEqual(['helper/revision/root', 'revision/p1-1', 'revision/p2-0']);
  });

  const row = (value: RichAccessContribution, page: string) => value.historySelections.find((selection) => selection.page === page) as never;
  const change = (value: RichAccessContribution) => value.accessChanges[0];
  const ROWS: [string, (value: any) => void][] = [
    ['historySelections missing a page', (v) => v.historySelections.pop()],
    ['historySelections twice for a page', (v) => v.historySelections.push(v.historySelections[0])],
    ['historySelections for an unknown page', (v) => v.historySelections.push({ ...v.historySelections[0], page: 'page/none' })],
    ['historySelections naming another page', (v) => ((row(v, 'page/p2') as any).page = 'page/p1')],
    ['an approval that does not exclude the past revision', (v) => ((row(v, 'page/p1') as any).approval = 'none')],
    ['an approval of none for unknown history access', (v) => ((row(v, 'page/p2') as any).approval = 'none')],
    ['an approval exclude-history for all', (v) => ((row(v, 'page/p2') as any).approval = 'exclude-history')],
    ['a diagnostic of another page', (v) => ((row(v, 'page/p1') as any).diagnosticIds = ['history-access:p2'])],
    ['selectedRevisionRefs missing one', (v) => v.selectedRevisionRefs.pop()],
    ['selectedRevisionRefs twice', (v) => v.selectedRevisionRefs.push(v.selectedRevisionRefs[0])],
    ['selectedRevisionRefs with an excluded revision', (v) => v.selectedRevisionRefs.push('revision/p1-0')],
    ['selectedRevisionRefs naming another revision', (v) => (v.selectedRevisionRefs[0] = 'revision/p1-0')],
    ['a synthetic Role twice', (v) => v.syntheticRoles.push(v.syntheticRoles[0])],
    ['a synthetic Role that is a source Role', (v) => (v.syntheticRoles[0].ref = 'role/r1')],
    ['a synthetic membership twice', (v) => v.syntheticMemberships.push(v.syntheticMemberships[0])],
    ['a synthetic membership of a Role that is not synthetic', (v) => (v.syntheticMemberships[0].role = 'role/r1')],
    ['a synthetic membership of an unknown person', (v) => (v.syntheticMemberships[0].person = 'person/none')],
    ['a synthetic Role missing for a membership', (v) => v.syntheticRoles.pop()],
    ['resolvedDecisionIds twice', (v) => v.resolvedDecisionIds.push(v.resolvedDecisionIds[0])],
    ['resolvedDecisionIds with an unknown diagnostic', (v) => v.resolvedDecisionIds.push('none')],
    ['resolvedDecisionIds naming another subject', (v) => (v.resolvedDecisionIds[0] = 'author:page/p2')],
    ['an approval of narrow-page without its row', (v) => ((row(v, 'page/p2') as any).approval = 'narrow-page')],
    ['accessChanges twice', (v) => v.accessChanges.push(v.accessChanges[0])],
    ['accessChanges without the approved row', (v) => v.accessChanges.pop()],
    ['an access change of an unknown subject', (v) => v.accessChanges.push({ ...change(v), subject: 'attachment/none', action: 'replace-attachment-access' })],
    ['an access change on another page', (v) => (change(v).page = 'page/p1')],
    ['an unknown target policy', (v) => (change(v).targetPolicyId = hex(123))],
    ['an unknown diagnostic in a change', (v) => (change(v).diagnosticIds = ['none'])],
    ['a before that is not the sealed record', (v) => (change(v).before.everyone = 'edit')],
    [
      'a principal of another person',
      (v) => change(v).after.principals.push({ principal: 'person', targetId: hex(5), ref: 'person/alice', name: 'alice', level: 'read' }),
    ],
    [
      'a principal listed twice',
      (v) => {
        const principal = { principal: 'role', targetId: hex(5), ref: null, name: 'x', level: 'read' };
        change(v).after.principals.push(principal, principal);
      },
    ],
    ['explicitPolicies twice for a page', (v) => v.explicitPolicies.push(v.explicitPolicies[0])],
    ['an explicit policy of an unknown page', (v) => (v.explicitPolicies[0].pageRef = 'page/none')],
    ['an explicit policy that changed its slot', (v) => (v.explicitPolicies[0].policyId = hex(9))],
    ['an explicit policy of another page', (v) => (v.explicitPolicies[0].pageRef = 'page/p2')],
  ];

  it.each(ROWS)('does not complete with %s', async (_name, edit) => {
    const result = await planWithAccess((value) => {
      edit(value);
      return value;
    });
    expect(result.kind).toBe('target-unusable');
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'preparation-rejected', reason: 'contribution-incomplete' }));
  });

  it('reports a permission diagnostic that access left unresolved as a missing decision', async () => {
    const result = await planWithAccess((value) => ({ ...value, resolvedDecisionIds: [] }));
    expect(result.kind).toBe('decisions-missing');
    expect(issuesOf(result)).toEqual([expect.objectContaining({ code: 'decision-missing', diagnosticId: 'history-access:p2' })]);
  });

  it('refuses an access value its parser rejects', async () => {
    const result = await planWithAccess((value) => ({ ...value, details: { provider: 'other' } }));
    expect(pick(issuesOf(result))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-invalid' }]);
  });

  it('stops when the synthetic entities change on the second pass', async () => {
    const access = stubAccess({
      ...RICH,
      edit: (value, call) => (call === 2 ? { ...value, syntheticRoles: [{ ref: SYNTHETIC_ROLE, name: 'other' }] } : value),
    });
    const result = await planOf(bundle, { providers: { ...stubProviders(), access } });
    expect(pick(issuesOf(result))).toEqual([{ code: 'preparation-rejected', reason: 'synthetic-changed' }]);
  });

  it('refuses a policy inherited from a page that is created later', async () => {
    const later = await planOf(bundle, {
      access: {
        ...RICH,
        explicit: ['page/p2'],
        edit: (value) => {
          const changed = structuredClone(value);
          changed.accessChanges.push({
            subject: 'page/p1',
            page: 'page/p1',
            action: 'replace-page-access',
            diagnosticIds: [],
            before: readers() as never,
            after: { everyone: 'read', anonymous: 'none', linkClaimant: 'none', principals: [] },
            targetPolicyId: changed.explicitPolicies[0].policyId,
          });
          return changed;
        },
      },
    });
    expect(pick(issuesOf(later))).toEqual([{ code: 'preparation-rejected', reason: 'anchor-order' }]);
  });

  it('renames both Roles when a synthetic Role collides with a source Role, keeping the source Role ids', async () => {
    const access = stubAccess({ ...RICH, edit: (value) => ({ ...value, syntheticRoles: [{ ref: SYNTHETIC_ROLE, name: 'r' }] }) });
    const plan = readyOf(await planOf(bundle, { providers: { ...stubProviders(), access } }));
    const [first, second] = access.calls as Extract<(typeof access.calls)[number], { mode: 'plan' }>[];
    const source = (draft: typeof first.draft) => draft.roles.find((role) => role.ref === 'role/r1')?.step;
    expect(second.draft.roles).toHaveLength(2);
    expect(source(second.draft)).toMatchObject({ roleId: (source(first.draft) as { roleId: string }).roleId });
    expect(plan.roles.map((role) => role.reason)).toEqual(['collision', 'collision']);
  });

  it('reports the Role renames that only the synthetic Role causes', async () => {
    const renamed = async (name: string, state = fakeTarget()) => {
      const access = stubAccess({ ...RICH, edit: (value) => ({ ...value, syntheticRoles: [{ ref: SYNTHETIC_ROLE, name }] }) });
      const result = await planOf(bundle, { state, providers: { ...stubProviders(), access } });
      readyOf(result);
      return reportOf(result)
        .names.filter((entry) => entry.ref === 'role/r1' || entry.ref === SYNTHETIC_ROLE)
        .map((entry) => [entry.ref, entry.from, entry.reason]);
    };
    expect(await renamed('r')).toEqual(
      expect.arrayContaining([
        ['role/r1', 'r', 'collision'],
        [SYNTHETIC_ROLE, 'r', 'collision'],
      ]),
    );
    const state = fakeTarget();
    state.occupiedNames = ['imported attachment readers'];
    expect(await renamed('attachment readers', state)).toEqual([[SYNTHETIC_ROLE, 'attachment readers', 'collision']]);
  });

  it('carries every widened and narrowed viewing range into the report', async () => {
    const after = { everyone: 'read' as const, anonymous: 'none' as const, linkClaimant: 'none' as const, principals: [] };
    const access = stubAccess({
      edit: (value) => {
        const changed = structuredClone(value);
        const narrowed = changed.historySelections.find((selection) => selection.page === 'page/p2') as { approval: string };
        narrowed.approval = 'narrow-page';
        const row = changed.accessChanges[0];
        Object.assign(row, { action: 'narrow-page-access' });
        const attachment = {
          ...row,
          subject: 'attachment/f1',
          page: 'page/p1',
          action: 'replace-attachment-access',
          diagnosticIds: [],
          before: readersBefore(),
          after,
        };
        const history = { ...row, subject: 'revision/p1-0', page: 'page/p1', action: 'expose-history', diagnosticIds: [], before: readersBefore(), after };
        changed.accessChanges.push(attachment as never, history as never);
        return changed;
      },
    });
    const result = await planOf(bundle, { providers: { ...stubProviders(), access } });
    const report = reportOf(result);
    expect(readyOf(result).permissions.value.accessChanges).toHaveLength(3);
    expect(report.accessChanges.map((change) => change.action)).toEqual(['narrow-page-access', 'replace-attachment-access', 'expose-history']);
    for (const language of ['ja', 'en'] as const) {
      const text = formatImportPlanReport(report, language);
      expect(text).toContain(language === 'ja' ? 'の添付' : 'attachment of ');
      expect(text).toContain(language === 'ja' ? 'の過去のバージョン' : 'earlier revision of ');
    }
  });

  const ATTACHMENTS: [string, Parameters<typeof stubAttachments>[0]][] = [
    ['a missing attachment', (v) => ({ ...v, attachments: [] })],
    ['an attachment twice', (v) => ({ ...v, attachments: [...v.attachments, ...v.attachments] })],
    ['an unknown attachment', (v) => ({ ...v, attachments: [...v.attachments, { ...v.attachments[0], ref: 'attachment/none' }] })],
    ['another attachment', (v) => ({ ...v, attachments: [{ ...v.attachments[0], ref: 'attachment/none' }] })],
    [
      'a refusal of an unknown attachment',
      (v) => ({
        ...v,
        refused: [{ ref: 'attachment/none', pageRef: 'page/p1', fileName: 'f', reasons: ['too-large'], size: 2, maxBytes: 1, scopeDigest: digestOf('s') }],
      }),
    ],
    [
      'an attachment that is also refused',
      (v) => ({
        ...v,
        refused: [{ ref: v.attachments[0].ref, pageRef: 'page/p1', fileName: 'f', reasons: ['too-large'], size: 2, maxBytes: 1, scopeDigest: digestOf('s') }],
      }),
    ],
  ];
  it.each(ATTACHMENTS)('does not complete with %s', async (_name, edit) => {
    const result = await planOf(bundle, { providers: { ...stubProviders(RICH), attachments: stubAttachments(edit) } });
    expect(pick(issuesOf(result))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-incomplete' }]);
  });

  it('rejects each refusal reason of an attachment on its own', async () => {
    const refusing = stubAttachments((v) => ({
      attachments: [],
      refused: [
        {
          ref: v.attachments[0].ref,
          pageRef: 'page/p1',
          fileName: 'f',
          reasons: ['too-large', 'disallowed-mime'],
          size: 2,
          maxBytes: 1,
          scopeDigest: digestOf('s'),
        },
      ],
    }));
    const result = await planOf(bundle, { providers: { ...stubProviders(RICH), attachments: refusing } });
    expect(pick(issuesOf(result))).toEqual([
      { code: 'decision-missing', reason: 'disallowed-mime' },
      { code: 'decision-missing', reason: 'too-large' },
    ]);
    expect(issuesOf(result).map((issue) => issue.decisionKind)).toEqual(['refusedFiles', 'refusedFiles']);
    expect(reportOf(result).state).toBe('decisions-missing');
  });

  const BODIES: [string, Parameters<typeof stubBodies>[0]][] = [
    ['a missing revision', (v) => ({ ...v, revisions: v.revisions.slice(1) })],
    ['a revision twice', (v) => ({ ...v, revisions: [...v.revisions, v.revisions[0]] })],
    ['an excluded revision', (v) => ({ ...v, revisions: [...v.revisions, { ...v.revisions[1], ref: 'revision/p1-0' }] })],
    ['another revision', (v) => ({ ...v, revisions: [{ ...v.revisions[0], ref: 'revision/none' }, ...v.revisions.slice(1)] })],
    ['a missing link', (v) => ({ ...v, links: v.links.slice(1) })],
    ['a link twice', (v) => ({ ...v, links: [...v.links, v.links[0]] })],
    ['an unknown link', (v) => ({ ...v, links: [...v.links, { ...v.links[0], ref: 'link/none' }] })],
    ['another link', (v) => ({ ...v, links: [{ ...v.links[0], ref: 'link/none' }, ...v.links.slice(1)] })],
    ['a link turned inert without a decision', (v) => ({ ...v, links: [{ ...v.links[0], disposition: 'inert' }, ...v.links.slice(1)] })],
    ['a link whose target changed', (v) => ({ ...v, links: [{ ...v.links[0], targetRef: 'page/p1' }, ...v.links.slice(1)] })],
  ];
  it.each(BODIES)('does not complete with %s', async (_name, edit) => {
    const result = await planOf(bundle, { providers: { ...stubProviders(RICH), bodies: stubBodies(edit) } });
    expect(pick(issuesOf(result))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-incomplete' }]);
  });

  it('refuses a body value its parser rejects', async () => {
    const bodies = stubBodies((v) => ({ ...v, revisions: [{ ...v.revisions[0], bodyBytes: 0 }, ...v.revisions.slice(1)] }));
    const result = await planOf(bundle, { providers: { ...stubProviders(RICH), bodies } });
    expect(pick(issuesOf(result))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-invalid' }]);
  });

  it('stops at the point where a provider is not connected', async () => {
    const providers = stubProviders(RICH);
    const noAccess = await planOf(bundle, { providers: {} });
    expect(noAccess.kind).toBe('permissions-pending');
    expect(reportOf(noAccess)).toMatchObject({ state: 'permissions-pending', issues: [], planDigest: null });
    const noPreparation = await planOf(bundle, { providers: { access: providers.access } });
    expect(noPreparation.kind).toBe('preparation-pending');
    if (noPreparation.kind !== 'preparation-pending') return;
    expect(noPreparation.targetPlan.preparation).toEqual({ kind: 'pending' });
    expect(noPreparation.targetPlan.links.find((link) => link.revision === 'revision/p1-0')?.disposition).toBe('excluded-revision');
    expect(await planOf(bundle, { providers: { access: providers.access, attachments: providers.attachments } })).toMatchObject({
      kind: 'preparation-pending',
    });
  });

  it('reports the issues of a provider as they are', async () => {
    const access = stubAccess();
    access.plan = async () => ({ kind: 'issues', issues: [{ code: 'preparation-rejected', refs: ['page/p1'], targetIds: [], subjects: [] }], complete: false });
    const result = await planOf(bundle, { providers: { access } });
    expect(result.kind).toBe('target-unusable');
    expect(reportOf(result)).toMatchObject({ complete: false });
    expect(issuesOf(result)[0].subjects).toEqual([expect.objectContaining({ path: '/imported/p1', title: 'p1' })]);
  });

  it('passes the body provider the versions and link plans the conversion accepts', async () => {
    const rich = await bundleOf({ p1: '[two](/p2) [web](https://example.invalid/) [x](/x)' });
    const bodies = stubBodies();
    readyOf(await planOf(rich, { providers: { ...stubProviders(), bodies }, mapping: { accept: { unresolvedLinks: 'text' } } }));
    const [input] = bodies.calls;
    if (input.mode !== 'plan') throw new Error('plan call');
    const links = input.draft.links.filter((link) => link.revision === 'revision/p1-1');
    expect(links.map((link) => [link.disposition, link.classification, link.diagnosticId !== null])).toEqual([
      ['rewrite', 'source', false],
      ['retain-external', 'external', false],
      ['inert', 'unresolved', true],
    ]);
  });

  it('never infers a source page from an external address on this wiki', async () => {
    const own = await bundleOf({ p2: `[here](${ORIGIN}/p1)` });
    const result = await planOf(own);
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'link-decision-missing', decisionKind: 'unresolvedLinks' }));
    const plan = readyOf(await planOf(own, { mapping: { accept: { unresolvedLinks: 'text' } } }));
    expect(plan.links.find((link) => link.revision === 'revision/p2-0')).toMatchObject({ targetRef: null, disposition: 'inert', classification: 'external' });
  });

  it('decides a lost fragment only when approved, found by the body provider or by the planner', async () => {
    const withFragment = await bundleOf({ p1: '[two](/p2#nowhere) ![f](/f1#frag)' });
    const pending = await planOf(withFragment);
    expect(issuesOf(pending)).toEqual([expect.objectContaining({ code: 'link-decision-missing', decisionKind: 'lostFragments' })]);
    const afterAttachment = await planOf(withFragment, { mapping: { except: [{ ref: issuesOf(pending)[0].refs[0], action: 'drop' }] } });
    expect(issuesOf(afterAttachment)).toEqual([expect.objectContaining({ decisionKind: 'lostFragments' })]);

    const plan = readyOf(await planOf(withFragment, { mapping: { accept: { lostFragments: 'drop' } } }));
    expect(plan.links.filter((link) => link.revision === 'revision/p1-1').map((link) => link.disposition)).toEqual(['drop-fragment', 'drop-fragment']);
    expect(plan.decisions.filter((decision) => decision.action === 'drop-fragment')).toHaveLength(2);
  });

  it('records the choice about an address that stays visible', async () => {
    const visible = await bundleOf({ p2: '[<span title="/p1">x</span>](/p1)' });
    const stopped = await planOf(visible);
    expect(issuesOf(stopped)).toEqual([expect.objectContaining({ code: 'source-address-visible', decisionKind: 'sourceAddresses' })]);
    const kept = readyOf(await planOf(visible, { mapping: { accept: { sourceAddresses: 'keep' } } }));
    expect(kept.sourceAddressText).toBe('keep');
    const excepted = readyOf(await planOf(visible, { mapping: { except: [{ ref: 'revision/p2-0', action: 'keep' }] } }));
    expect(excepted.sourceAddressText).toBe('stop');
    expect(excepted.decisions).toContainEqual(expect.objectContaining({ subject: 'source-address', action: 'keep', ref: 'revision/p2-0' }));
    const refused = await planOf(visible, { mapping: { accept: { sourceAddresses: 'keep' }, except: [{ ref: 'revision/p2-0', action: 'stop' }] } });
    expect(issuesOf(refused)).toContainEqual(expect.objectContaining({ code: 'source-address-visible' }));
  });
});

// ---------------------------------------------------------------------------------------------
// C9: order and determinism
// ---------------------------------------------------------------------------------------------

describe('target plan: order and determinism (AC-20)', () => {
  const TWIN = encodeBundleRef('page', 'twin');
  const twinRecords: ImportRecord[] = [
    { ...pageOf('twin', null, 'same-as-page'), ref: TWIN, pathCandidate: ['p1'], pageKind: 'portal', currentRevision: ref('revision', 'twin-0') },
    ...withLinks(revisionOf('twin', 0, true, 'portal of p1')),
    completePolicy(TWIN),
  ];
  const mapping: Partial<ImportMappingFile> = { twins: [{ ordinary: 'page/p1', portal: 'page/twin' }] };

  it('renames both pages of one name and reports the change', async () => {
    const twin: ImportRecord[] = [
      { ...pageOf('p3', 'p1', 'same-as-page'), pathCandidate: ['p2'] },
      ...withLinks(revisionOf('p3', 0, true, 'three')),
      completePolicy(ref('page', 'p3')),
    ];
    const report = reportOf(await planOf(await bundleOf({ records: twin })));
    expect(report.names.filter((name) => name.reason === 'collision').map((name) => [name.ref, name.from])).toEqual([
      ['page/p2', '/imported/p2'],
      ['page/p3', '/imported/p2'],
    ]);
    expect(formatImportPlanReport(report, 'en')).toContain('duplicate page name');
    // Each page the rows name appears once, in reference order.
    expect(report.pages.map((page) => page.ref)).toEqual([...new Set(report.names.map((name) => name.ref).filter((ref) => ref.startsWith('page/')))].sort());
  });

  it('runs people, Roles, memberships, then one block per page, shallow and portal first', async () => {
    const plan = readyOf(await planOf(await bundleOf({ records: twinRecords }), { mapping }));
    expect(plan.steps.map((step) => `${step.kind} ${step.ref}`)).toEqual([
      'person.create person/alice',
      'person.create person/bob',
      'role.create role/r1',
      expect.stringMatching(/^membership\.add roleMembership\//),
      'page.create helper/root',
      'page.verify helper/root',
      'page.create page/twin',
      'page.verify page/twin',
      'attachment.store attachment/f1',
      'page.create page/p1',
      'revision.append revision/p1-1',
      'page.verify page/p1',
      'page.create page/p2',
      'page.verify page/p2',
      'run.verify helper/run',
    ]);
    expect(plan.steps.map((step) => step.index)).toEqual(plan.steps.map((_, i) => i));
  });

  it('gives identical bytes for identical inputs, whatever order the target returns its rows in', async () => {
    const role2 = ref('role', 'r2');
    const carol = ref('person', 'carol');
    const bundle = await bundleOf({
      records: [
        ...twinRecords,
        { kind: 'role', ref: role2, name: 's', sourceName: 'S', ownership: 'source-static', synthetic: false },
        { kind: 'person', ref: carol, displayName: 'carol', email: 'carol@example.invalid', username: 'carol', missingAttributes: [] },
        { kind: 'roleMembership', ref: derivedRef('roleMembership', [role2, carol]), role: role2, person: carol },
      ],
    });
    const mapped: Partial<ImportMappingFile> = {
      ...mapping,
      people: [
        { person: 'person/alice', userId: hex(100) },
        { person: 'person/bob', userId: hex(101) },
      ],
      roles: [
        { role: 'role/r1', roleId: hex(200) },
        { role: 'role/r2', roleId: hex(201) },
      ],
    };
    const state = fakeTarget();
    const ancestor = (n: number, at: string) => ({
      id: hex(n),
      path: at,
      authorizationPath: at,
      status: 'published',
      redirectTo: null,
      requestedPath: null,
      transitionOwner: null,
      revision: null,
      currentRevision: null,
      accessGeneration: 1,
      effectiveAccessPolicyId: null,
      ownedPolicy: null,
    });
    state.ancestors = [ancestor(1, '/'), ancestor(2, '/imported-root')];
    state.people = [
      { userId: hex(100), username: 'a', name: 'A', email: 'a@x.invalid', status: 2, admin: false },
      { userId: hex(101), username: 'b', name: 'B', email: 'b@x.invalid', status: 2, admin: false },
    ];
    state.emailConflicts = [{ value: 'carol@example.invalid', userIds: [hex(7), hex(3)] }];
    const role = {
      roleId: hex(200),
      stateRevision: 's',
      displayName: 'R',
      normalizedName: 'r',
      description: '',
      color: null,
      order: 1,
      membership: 'explicit' as const,
      protected: false,
    };
    state.roles = [role, { ...role, roleId: hex(201), normalizedName: 'q' }];
    const first = readyOf(await planOf(bundle, { state, mapping: mapped }));
    // The rows of both reads reach the plan, so their order could show.
    expect(first.people.filter((entry) => entry.step.kind === 'person.map')).toHaveLength(2);
    expect(first.roles.filter((entry) => entry.step.kind === 'role.map')).toHaveLength(2);
    state.ancestors.reverse();
    state.people.reverse();
    state.emailConflicts.reverse();
    state.roles.reverse();
    const second = readyOf(await planOf(bundle, { state, mapping: mapped }));
    expect(bytes(second).equals(bytes(first))).toBe(true);
  });

  it('gives the same plan when the records of the bundle come in another order', async () => {
    const role = ref('role', 'r2');
    const bob = ref('person', 'bob');
    const more: ImportRecord[] = [
      { kind: 'role', ref: role, name: 's', sourceName: 'S', ownership: 'source-static', synthetic: false },
      { kind: 'roleMembership', ref: derivedRef('roleMembership', [role, bob]), role, person: bob },
    ];
    const forward = await bundleOf({ records: more });
    const reversed = await bundleOf({ records: more, reversed: true });
    expect(reversed.bundleDigest).not.toBe(forward.bundleDigest);
    // Only what is derived from the bytes of the bundle may differ.
    const strip = (plan: ImportPlan) => {
      const { bundleDigest: _b, mappingDigest: _m, decisions, ...rest } = plan;
      return bytes({ ...rest, decisions: decisions.map(({ scopeDigest: _s, ...decision }) => decision) }).toString();
    };
    expect(strip(readyOf(await planOf(reversed)))).toBe(strip(readyOf(await planOf(forward))));
  });

  it('gives identical bytes when the providers list their results in another order', async () => {
    const bundle = await bundleOf();
    const first = readyOf(await planOf(bundle));
    const attachments = stubAttachments((value) => ({ ...value, attachments: [...value.attachments].reverse() }));
    const bodies = stubBodies((value) => ({ revisions: [...value.revisions].reverse(), links: [...value.links].reverse() }));
    const second = readyOf(await planOf(bundle, { providers: { ...stubProviders(), attachments, bodies } }));
    expect(bytes(second).equals(bytes(first))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// C11: re-check
// ---------------------------------------------------------------------------------------------

describe('target plan: re-check before apply (AC-22)', () => {
  const MAPPED_USER = hex(500);
  const MAPPED_ROLE = hex(600);
  const mapping: Partial<ImportMappingFile> = {
    people: [{ person: 'person/alice', userId: MAPPED_USER }],
    roles: [{ role: 'role/r1', roleId: MAPPED_ROLE }],
  };
  const baseState = (): FakeTarget => {
    const state = fakeTarget();
    state.people = [{ userId: MAPPED_USER, username: 'ally', name: 'Ally', email: 'ally@x.invalid', status: 2, admin: false }];
    state.roles = [
      {
        roleId: MAPPED_ROLE,
        stateRevision: 'rs1',
        displayName: 'Editors',
        normalizedName: 'editors',
        description: '',
        color: null,
        order: 1,
        membership: 'explicit',
        protected: false,
      },
    ];
    state.uses.set(MAPPED_ROLE, [{ policyId: hex(700), headRevision: 'h1', anchorPageId: hex(701), level: 'edit', path: '/handbook/' }]);
    state.actors.set(MAPPED_USER, { generation: 3, roleIds: [], createdAt: '2025-01-01T00:00:00.000Z' });
    return state;
  };

  let bundle: Bundle;
  let plan: ImportPlan;
  let digest: string;
  beforeAll(async () => {
    bundle = await bundleOf();
    const result = await planOf(bundle, { state: baseState(), mapping, access: RICH });
    plan = readyOf(result);
    digest = reportOf(result).planDigest as string;
  });

  const recheck = async (state: FakeTarget, providers: ImportPlanProviders = stubProviders(RICH), dir = bundle.dir, expected = digest) =>
    recheckImportPlan({ bundleDir: dir, plan, expectedDigest: expected, target: readerOf(state), providers });

  const snapshot = async (dir: string) => {
    const files = (await fs.readdir(dir, { recursive: true })).map(String).sort();
    return Promise.all(
      files.map(async (name) => {
        const stat = await fs.stat(path.join(dir, name));
        return [name, stat.mtimeMs, stat.isFile() ? sha256Hex(await fs.readFile(path.join(dir, name))) : null];
      }),
    );
  };

  it('matches an unchanged target without allocating or writing anything', async () => {
    const before = await snapshot(bundle.dir);
    const state = baseState();
    expect(await recheck(state)).toEqual({ kind: 'matches' });
    expect(await snapshot(bundle.dir)).toEqual(before);
  });

  const changes: [string, (state: FakeTarget) => void, string, string?][] = [
    ['installation identity', (s) => (s.facts = { ...s.facts, identity: digestOf('other') }), 'target-changed', 'identity'],
    ['build version', (s) => (s.facts = { ...s.facts, buildVersion: '2.6.1' }), 'target-not-ready'],
    ['cutover version', (s) => (s.facts = { ...s.facts, activation: { ...s.facts.activation, cutoverVersion: 2 } }), 'target-changed', 'activation'],
    ['root head', (s) => (s.facts = { ...s.facts, root: { ...s.facts.root, headRevision: 'head-2' } }), 'target-changed', 'root'],
    ['Everyone', (s) => (s.facts = { ...s.facts, everyoneId: hex(1) }), 'target-changed', 'everyoneId'],
    ['gate epoch', (s) => (s.facts = { ...s.facts, gateEpoch: 2 }), 'target-changed', 'gateEpoch'],
    ['public origins', (s) => (s.facts = { ...s.facts, origins: [ORIGIN, 'https://other.invalid'] }), 'target-changed', 'origins'],
    [
      'backlink origins',
      (s) => (s.facts = { ...s.facts, originInputs: { ...s.facts.originInputs, backlinkOrigins: ['https://b.invalid'] } }),
      'target-changed',
      'originInputs',
    ],
    [
      'the spelling of a backlink origin',
      (s) => (s.facts = { ...s.facts, originInputs: { ...s.facts.originInputs, backlinkOrigins: [`${ORIGIN}/`] } }),
      'target-changed',
      'originInputs',
    ],
    [
      'loopback handling',
      (s) => (s.facts = { ...s.facts, originInputs: { ...s.facts.originInputs, loopbackInternal: false } }),
      'target-changed',
      'originInputs',
    ],
    ['upload limit', (s) => (s.facts = { ...s.facts, upload: { ...s.facts.upload, maxBytes: 1 } }), 'target-changed', 'upload'],
    ['upload types', (s) => (s.facts = { ...s.facts, upload: { ...s.facts.upload, allowedMime: [] } }), 'target-changed', 'upload'],
    ['storage driver', (s) => (s.facts = { ...s.facts, storage: { driverName: 's3' } }), 'target-changed', 'storage'],
    ['missing storage', (s) => (s.facts = { ...s.facts, storage: null }), 'target-not-ready'],
    ['search driver', (s) => (s.facts = { ...s.facts, search: { driverName: 'es' } }), 'target-changed', 'search'],
    [
      'an ancestor',
      (s) =>
        (s.ancestors = [
          {
            id: hex(9),
            path: '/',
            authorizationPath: '/',
            status: null,
            redirectTo: null,
            requestedPath: null,
            transitionOwner: null,
            revision: null,
            currentRevision: null,
            accessGeneration: null,
            effectiveAccessPolicyId: null,
            ownedPolicy: null,
          },
        ]),
      'target-changed',
      'ancestors',
    ],
    [
      'a page in the region',
      (s) =>
        (s.region = [{ id: hex(9), path: '/imported/x', authorizationPath: null, status: null, redirectTo: null, requestedPath: null, transitionOwner: null }]),
      'prefix-occupied',
    ],
    ['the mapped person name', (s) => (s.people[0] = { ...s.people[0], name: 'Other' }), 'target-changed', 'people'],
    ['the mapped person email', (s) => (s.people[0] = { ...s.people[0], email: 'o@x.invalid' }), 'target-changed', 'people'],
    ['the mapped person status', (s) => (s.people[0] = { ...s.people[0], status: 3 }), 'target-changed', 'people'],
    ['the mapped person admin flag', (s) => (s.people[0] = { ...s.people[0], admin: true }), 'target-changed', 'people'],
    ['the mapped person being unusable', (s) => (s.people[0] = { ...s.people[0], status: 1 }), 'mapped-person-unusable'],
    ['the mapped person gone', (s) => (s.people = []), 'mapped-person-unusable'],
    ['the mapped person ineligible', (s) => (s.ineligibleIds = [MAPPED_USER]), 'mapped-person-unusable'],
    ['a taken username', (s) => (s.usernameConflicts = [{ value: 'bob', userIds: [hex(1)] }]), 'identity-taken'],
    [
      'a taken synthetic email',
      (s) => (s.emailConflicts = [{ value: plan.people.find((p) => p.ref === 'person/bob')?.syntheticEmail as string, userIds: [hex(1)] }]),
      'identity-taken',
    ],
    ['the mapped Role order', (s) => (s.roles[0] = { ...s.roles[0], order: 2 }), 'target-changed', 'roles'],
    ['the mapped Role name', (s) => (s.roles[0] = { ...s.roles[0], displayName: 'X' }), 'target-changed', 'roles'],
    ['the mapped Role gone', (s) => (s.roles = []), 'mapped-role-unusable'],
    ['the mapped Role unusable', (s) => (s.invalidRoleIds = [MAPPED_ROLE]), 'mapped-role-unusable'],
    [
      'a new Role name taken',
      (s) =>
        (s.occupiedNames = [
          plan.roles.find((r) => r.ref === SYNTHETIC_ROLE)?.step.kind === 'role.create'
            ? (plan.roles.find((r) => r.ref === SYNTHETIC_ROLE)?.step as { normalizedName: string }).normalizedName
            : '',
        ]),
      'identity-taken',
    ],
    ['the Role limit', (s) => (s.activeCount = 100_000), 'role-limit'],
    [
      'the actor generation',
      (s) => s.actors.set(MAPPED_USER, { generation: 4, roleIds: [], createdAt: '2025-01-01T00:00:00.000Z' }),
      'target-changed',
      'memberships',
    ],
    [
      'the actor Roles',
      (s) => s.actors.set(MAPPED_USER, { generation: 3, roleIds: [hex(1)], createdAt: '2025-01-01T00:00:00.000Z' }),
      'target-changed',
      'memberships',
    ],
    [
      'a relation row',
      (s) => s.relations.set(`${MAPPED_USER}:${MAPPED_ROLE}`, { present: false, actorGeneration: 1, createdAt: '2025-01-01T00:00:00.000Z' }),
      'target-changed',
      'memberships',
    ],
    [
      'a Role use',
      (s) => s.uses.set(MAPPED_ROLE, [{ ...((s.uses.get(MAPPED_ROLE) as never[])[0] as object), level: 'read' } as never]),
      'target-changed',
      'existingPolicyUses',
    ],
    [
      'the anchor path of a Role use',
      (s) => s.uses.set(MAPPED_ROLE, [{ ...((s.uses.get(MAPPED_ROLE) as never[])[0] as object), path: '/other/' } as never]),
      'target-changed',
      'existingPolicyUses',
    ],
    [
      'a new Role use',
      (s) => s.uses.get(MAPPED_ROLE)?.push({ policyId: hex(702), headRevision: 'h', anchorPageId: null, level: 'read', path: '/' }),
      'target-changed',
      'existingPolicyUses',
    ],
    ['the mapped person username', (s) => (s.people[0] = { ...s.people[0], username: 'other' }), 'target-changed', 'people'],
    [
      'the evidence of activation',
      (s) => (s.facts = { ...s.facts, activation: { ...s.facts.activation, evidenceDigest: digestOf('e') } }),
      'target-changed',
      'activation',
    ],
    [
      'configured origins',
      (s) => (s.facts = { ...s.facts, originInputs: { ...s.facts.originInputs, configured: ['https://c.invalid'] } }),
      'target-changed',
      'originInputs',
    ],
    ['the mapped Role state revision', (s) => (s.roles[0] = { ...s.roles[0], stateRevision: 'rs2' }), 'target-changed', 'roles'],
    ['the mapped Role normalized name', (s) => (s.roles[0] = { ...s.roles[0], normalizedName: 'other' }), 'target-changed', 'roles'],
    ['the mapped Role description', (s) => (s.roles[0] = { ...s.roles[0], description: 'd' }), 'target-changed', 'roles'],
    ['the mapped Role color', (s) => (s.roles[0] = { ...s.roles[0], color: '#000000' }), 'target-changed', 'roles'],
    ['the mapped Role protection', (s) => (s.roles[0] = { ...s.roles[0], protected: true }), 'target-changed', 'roles'],
    [
      'the actor creation time',
      (s) => s.actors.set(MAPPED_USER, { generation: 3, roleIds: [], createdAt: '2025-02-01T00:00:00.000Z' }),
      'target-changed',
      'memberships',
    ],
    [
      'the head of a Role use',
      (s) => s.uses.set(MAPPED_ROLE, [{ ...((s.uses.get(MAPPED_ROLE) as never[])[0] as object), headRevision: 'h2' } as never]),
      'target-changed',
      'existingPolicyUses',
    ],
    ['a removed Role use', (s) => s.uses.set(MAPPED_ROLE, []), 'target-changed', 'existingPolicyUses'],
    ['a planned path being no longer creatable', () => undefined, 'path-collision'],
    ['a planned path no longer surviving a URL round trip', () => undefined, 'path-collision'],
    ['the prefix no longer being creatable', () => undefined, 'prefix-invalid', 'prefix'],
    [
      'the number of Roles of the mapped person',
      (s) =>
        s.actors.set(MAPPED_USER, {
          generation: 3,
          roleIds: Array.from({ length: MAX_ROLES_PER_USER }, (_, n) => hex(2000 + n)),
          createdAt: '2025-01-01T00:00:00.000Z',
        }),
      'role-limit',
    ],
  ];

  it.each(changes)('stops when %s changes', async (...[name, mutate, code, field]) => {
    const state = baseState();
    mutate(state);
    const reader = readerOf(state);
    const overrides: Record<string, Partial<typeof reader>> = {
      'a planned path being no longer creatable': {
        isCreatablePath: (candidate: string) => candidate !== '/imported/p1' && reader.isCreatablePath(candidate),
      },
      'a planned path no longer surviving a URL round trip': {
        decodePath: (candidate: string) => (candidate === '/imported/p1' ? '/imported/other' : candidate),
      },
      'the prefix no longer being creatable': {
        isCreatablePath: (candidate: string) => candidate !== '/imported' && reader.isCreatablePath(candidate),
      },
    };
    const target = { ...reader, ...overrides[name] };
    const result = await recheckImportPlan({ bundleDir: bundle.dir, plan, expectedDigest: digest, target, providers: stubProviders(RICH) });
    expect(result.kind).toBe('changed');
    if (result.kind !== 'changed') return;
    expect(result.report).toMatchObject({ state: 'target-unusable', planDigest: null });
    expect(result.report.issues).toContainEqual(expect.objectContaining({ code, ...(field && { field }) }));
  });

  const IDENTITY_KINDS = [
    'attachment',
    'audit-operation',
    'creation',
    'history-entry',
    'history-operation',
    'manifest',
    'operation',
    'page',
    'policy',
    'revision',
    'role',
    'stage',
    'user',
  ];
  const allocatedIdentities = () =>
    collectAllocatedIdentities({
      runId: plan.runId,
      people: plan.people,
      roles: plan.roles,
      memberships: plan.memberships,
      pages: plan.pages,
      revisions: plan.revisions,
      policySlots: plan.permissions.value.explicitPolicies,
      attachments: plan.attachments,
    });

  // Every kind of identity is in this plan, so none of them goes unchecked below.
  it('allocates an identifier of every kind', () => {
    expect([...new Set(allocatedIdentities().map((identity) => identity.kind))].sort()).toEqual(IDENTITY_KINDS);
  });

  it.each(IDENTITY_KINDS)('stops when any allocated %s identifier is taken', async (kind) => {
    for (const { id } of allocatedIdentities().filter((identity) => identity.kind === kind)) {
      const state = baseState();
      state.takenIds.add(id);
      const result = await recheck(state);
      expect(result.kind === 'changed' && result.report.issues.map((issue) => issue.code)).toEqual(['identity-taken']);
    }
  });

  it('stops when a provider declares something else', async () => {
    const changedAccess = stubAccess(RICH);
    changedAccess.plan = async (input) => {
      if (input.mode !== 'recheck') throw new Error('recheck only');
      return { kind: 'complete', value: { ...structuredClone(input.access), details: { provider: 'fixture', note: 'x' } } };
    };
    const attachments = stubAttachments((value) => ({ ...value, attachments: [{ ...value.attachments[0], effectiveMime: 'image/png' }] }));
    const bodies = stubBodies((value) => ({ ...value, revisions: [{ ...value.revisions[0], metaSha256: digestOf('other') }, ...value.revisions.slice(1)] }));
    const links = stubBodies((value) => ({ ...value, links: value.links.slice(1) }));
    const refused = stubAttachments((value) => ({
      attachments: [],
      refused: [{ ref: value.attachments[0].ref, pageRef: 'page/p1', fileName: 'f', reasons: ['too-large'], size: 2, maxBytes: 1, scopeDigest: digestOf('s') }],
    }));
    const cases: [ImportPlanProviders, string][] = [
      [{ ...stubProviders(RICH), access: changedAccess }, 'permissions'],
      [{ ...stubProviders(RICH), attachments }, 'attachments'],
      [{ ...stubProviders(RICH), attachments: refused }, 'attachments'],
      [{ ...stubProviders(RICH), bodies }, 'revisions'],
      [{ ...stubProviders(RICH), bodies: links }, 'links'],
    ];
    for (const [providers, field] of cases) {
      const result = await recheck(baseState(), providers);
      expect(result.kind === 'changed' && result.report.issues.map((issue) => issue.field)).toContain(field);
    }
    const failing = stubAccess(RICH);
    failing.plan = async () => ({
      kind: 'issues',
      issues: [{ code: 'target-not-ready', refs: [], targetIds: [], subjects: [], reason: 'gate' }],
      complete: false,
    });
    const result = await recheck(baseState(), { ...stubProviders(RICH), access: failing });
    expect(result.kind === 'changed' && [result.report.complete, result.report.issues.map((issue) => issue.reason)]).toEqual([false, ['gate']]);
  });

  it('reports a provider value its parser rejects as a rejected preparation', async () => {
    const attachments = stubAttachments((value) => ({ ...value, attachments: [{ ...value.attachments[0], size: -1 }] }));
    const result = await recheck(baseState(), { ...stubProviders(RICH), attachments });
    expect(result.kind === 'changed' && pick(result.report.issues)).toEqual([{ code: 'preparation-rejected', reason: 'contribution-invalid' }]);
  });

  it('refuses a plan or a bundle that is not the accepted one', async () => {
    await expect(recheck(baseState(), stubProviders(RICH), bundle.dir, digestOf('other'))).rejects.toMatchObject({ reason: 'digest' });
    const other = await bundleOf({ reversed: true });
    await expect(recheck(baseState(), stubProviders(RICH), other.dir)).rejects.toMatchObject({ reason: 'bundle' });
    await expect(recheck(baseState(), {})).rejects.toBeInstanceOf(ImportPlanError);
  });

  it('stops when an exclusion of the plan no longer re-derives', async () => {
    const excluding = await bundleOf({ p1Old: '[x](/x)', author: { p1Old: null } });
    const result = await planOf(excluding, { access: RICH });
    const planned = readyOf(result);
    const decisions = planned.decisions.filter((decision) => decision.action !== 'exclude-revision');
    expect(decisions.length).toBeLessThan(planned.decisions.length);
    const tampered = { ...planned, decisions };
    const recheckResult = await recheckImportPlan({
      bundleDir: excluding.dir,
      plan: tampered,
      expectedDigest: digestImportPlan(tampered),
      target: readerOf(fakeTarget()),
      providers: stubProviders(RICH),
    });
    expect(recheckResult.kind === 'changed' && recheckResult.report.issues.map((issue) => issue.field)).toContain('decisions');
  });

  it('stops when a decision of the plan no longer follows from the bundle', async () => {
    const tampered = structuredClone(plan) as ImportPlan & { decisions: { scopeDigest: string }[] };
    tampered.decisions[0].scopeDigest = digestOf('forged');
    const result = await recheckImportPlan({
      bundleDir: bundle.dir,
      plan: tampered,
      expectedDigest: digestImportPlan(tampered),
      target: readerOf(baseState()),
      providers: stubProviders(RICH),
    });
    expect(result.kind === 'changed' && result.report.issues.map((issue) => issue.field)).toContain('decisions');
  });

  it('stops when the target is no longer ready, and when the plan names another source', async () => {
    const reader = readerOf(baseState());
    const busy = {
      ...reader,
      readTargetFacts: async () => {
        throw new ImportPlanError('target-not-ready', 'gate');
      },
    };
    const notReady = await recheckImportPlan({ bundleDir: bundle.dir, plan, expectedDigest: digest, target: busy, providers: stubProviders(RICH) });
    expect(notReady.kind === 'changed' && notReady.report.issues.map((issue) => [issue.code, issue.reason])).toEqual([['target-not-ready', 'gate']]);

    const renamed = { ...plan, adapter: { name: 'other', version: '1' } };
    const other = await recheckImportPlan({
      bundleDir: bundle.dir,
      plan: renamed,
      expectedDigest: digestImportPlan(renamed),
      target: readerOf(baseState()),
      providers: stubProviders(RICH),
    });
    expect(other.kind === 'changed' && other.report.issues.map((issue) => issue.field)).toEqual(['source']);
  });

  it('compares values larger than the default node bound', async () => {
    const items = Array.from({ length: 40_000 }, (_, i) => i);
    const access: AccessOptions = { ...RICH, edit: (value) => ({ ...value, details: { provider: 'fixture', items } }) };
    const result = await planOf(bundle, { state: baseState(), mapping, access });
    const big = readyOf(result);
    const again = await recheckImportPlan({
      bundleDir: bundle.dir,
      plan: big,
      expectedDigest: reportOf(result).planDigest as string,
      target: readerOf(baseState()),
      providers: stubProviders(RICH),
    });
    expect(again).toEqual({ kind: 'matches' });
  });

  it('compares a preparation larger than the default node bound', async () => {
    // Every fragment is seven nodes, so these are just over the bound, and the refs are short because each is decoded
    // several times. The conversion itself does not look at what a provider declares here.
    const fragments = Array.from({ length: 5_000 }, (_, i) => ({
      link: ref('link', String(i)),
      anchorId: `a${i}`,
      targetRevision: ref('revision', 'p2-0'),
    }));
    const declaring = (anchor: string) =>
      stubBodies((value) => ({
        ...value,
        revisions: value.revisions.map((revision, i) =>
          i === 0 ? { ...revision, fragments: [...fragments.slice(1), { ...fragments[0], anchorId: anchor }] } : revision,
        ),
      }));
    const result = await planOf(bundle, { state: baseState(), mapping, providers: { ...stubProviders(RICH), bodies: declaring('a0') } });
    const big = readyOf(result);
    const again = (anchor: string) =>
      recheckImportPlan({
        bundleDir: bundle.dir,
        plan: big,
        expectedDigest: reportOf(result).planDigest as string,
        target: readerOf(baseState()),
        providers: { ...stubProviders(RICH), bodies: declaring(anchor) },
      });
    expect(await again('a0')).toEqual({ kind: 'matches' });
    const different = await again('other');
    expect(different.kind === 'changed' && different.report.issues.map((issue) => issue.field)).toEqual(['revisions']);
  });

  it.each(['api', 'file'] as const)('plans and re-checks a %s-style sealed bundle', async (style) => {
    const parent = freshDir(style);
    await fs.mkdir(parent);
    const built = style === 'api' ? await buildApiStyleBundle(parent) : await buildFileStyleBundle(parent);
    const mappingFile = await writeMapping(root, built.bundleDigest, {
      helperAuthor: style === 'api' ? 'person/alice' : 'missing-person',
      accept: {
        unresolvedLinks: 'text',
        lostFragments: 'drop',
        emptyBodies: 'note',
        missingParents: 'root',
        missingAuthors: 'missing-person',
        conversionLosses: 'accept',
        omittedData: 'accept',
        sourceAddresses: 'keep',
      },
    });
    const state = fakeTarget();
    const before = await snapshot(built.dir);
    const result = await planImportTarget({ bundleDir: built.dir, mappingFile, target: readerOf(state) }, stubProviders(), { ids: fixedIds() });
    const planned = readyOf(result);
    // The mapping file is no longer read.
    await fs.rm(mappingFile);
    const again = await recheckImportPlan({
      bundleDir: built.dir,
      plan: planned,
      expectedDigest: reportOf(result).planDigest as string,
      target: readerOf(state),
      providers: stubProviders(),
    });
    expect(again).toEqual({ kind: 'matches' });
    expect(await snapshot(built.dir)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// C12
// ---------------------------------------------------------------------------------------------

describe('target plan: bounds and the plan file (AC-23)', () => {
  it('reports an exceeded working budget as a bound, not as a read failure', async () => {
    const result = await planOf(await bundleOf(), { options: { planWorkingBytes: 4096 } });
    expect(result.kind).toBe('target-unusable');
    expect(issuesOf(result)).toEqual([
      expect.objectContaining({ code: 'import.bound.exceeded', field: 'planWorkingBytes', limit: 4096, observed: expect.any(Number) }),
    ]);
    expect(reportOf(result).complete).toBe(false);
  });

  it('reports a value deeper than the plan allows as a bound', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 80; i++) deep = [deep];
    const result = await planOf(await bundleOf(), { access: { edit: (value) => ({ ...value, details: { provider: 'fixture', items: deep as never } }) } });
    expect(issuesOf(result).map((issue) => issue.code)).toContain('import.bound.exceeded');
  });

  it('throws an abort', async () => {
    const reason = new Error('stop');
    await expect(planOf(await bundleOf(), { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    const controller = new AbortController();
    const access = stubAccess();
    const plan = access.plan;
    access.plan = async (input) => {
      controller.abort(reason);
      return plan(input);
    };
    await expect(planOf(await bundleOf(), { signal: controller.signal, providers: { ...stubProviders(), access } })).rejects.toBe(reason);
  });

  it('writes a planned plan and reads it back unchanged', async () => {
    const bundle = await bundleOf();
    const plan = readyOf(await planOf(bundle, { access: RICH }));
    const file = path.join(root, 'plan.json');
    const providers = stubProviders(RICH);
    const { planDigest } = await writeImportPlan(plan, file, bundle.dir, providers);
    expect(await readImportPlan(file, planDigest, providers)).toEqual(plan);
  });

  it('refuses to write a plan whose exclusions do not re-derive from the bundle', async () => {
    const bundle = await bundleOf({ p1Old: '[x](/x)', author: { p1Old: null } });
    const plan = readyOf(await planOf(bundle, { access: RICH }));
    const providers = stubProviders(RICH);
    const excluded = plan.decisions.find((decision) => decision.action === 'exclude-revision') as ImportPlan['decisions'][number];
    for (const [name, decisions] of [
      ['missing', plan.decisions.filter((decision) => decision !== excluded)],
      ['replaced', plan.decisions.map((decision) => (decision === excluded ? { ...decision, scopeDigest: digestOf('x') } : decision))],
      ['extra', [...plan.decisions, { ...excluded, id: 'extra' }]],
    ] as const) {
      await expect(writeImportPlan({ ...plan, decisions }, path.join(root, `refused-${name}.json`), bundle.dir, providers)).rejects.toMatchObject({
        code: 'plan-io-invalid',
        context: { field: 'decisions' },
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// C10
// ---------------------------------------------------------------------------------------------

const emptyReport = (overrides: Partial<ImportPlanReport>): ImportPlanReport => ({
  state: 'ready',
  issues: [],
  complete: true,
  counts: null,
  prefix: '/imported',
  origins: [ORIGIN],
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
  ...overrides,
});

const counts = (overrides: Record<string, number | null>): ImportPlanReport['counts'] =>
  ({
    source: { person: 0, role: 0, roleMembership: 0, page: 3, revision: 5, policy: 0, attachment: 1, link: 0, diagnostic: 0 },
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
    ...overrides,
  }) as ImportPlanReport['counts'];

const page = (ref_: string, at: string, title: string) => ({ kind: 'page' as const, ref: ref_ as never, path: at, title, name: null });
const GUIDE = page('page/a-guide', '/imported/Guide', 'Guide');
const FAQ = page('page/b-faq', '/imported/FAQ', 'FAQ');

const readyRows: RichAccessContribution['accessChanges'] = [
  {
    subject: 'attachment/a1',
    page: 'page/a-guide',
    action: 'replace-attachment-access',
    diagnosticIds: [],
    before: { everyone: 'none', anonymous: 'none', linkClaimant: 'none', principals: [{ principal: 'role', ref: 'role/editors', level: 'read' }] },
    after: {
      everyone: 'read',
      anonymous: 'none',
      linkClaimant: 'none',
      principals: [{ principal: 'role', targetId: hex(2), ref: 'role/editors', name: 'Editors', level: 'read' }],
    },
    targetPolicyId: hex(3),
  },
];
const readyExample = emptyReport({
  counts: counts({
    peopleCreate: 2,
    rolesCreate: 1,
    membershipAdd: 2,
    pageOrdinary: 2,
    pagePortal: 1,
    revisionsSelected: 5,
    attachments: 1,
    peopleMap: 1,
    rolesMap: 1,
    membershipAlready: 1,
    preparedBodyBytes: 6200,
    targetOriginalBlobBytes: 8192,
  }),
  existingRoleUses: [
    {
      userId: hex(1),
      username: 'aya',
      roleId: hex(2),
      roleName: 'Editors',
      suspended: false,
      uses: [{ policyId: hex(3), headRevision: 'h', anchorPageId: null, level: 'edit', path: '/handbook/' }],
    },
  ],
  ...packAccessValues(readyRows),
  pages: [GUIDE, page('page/c-old', '/imported/import-0123456789abcdef', 'Guide')],
  names: [{ ref: 'page/c-old', from: '/imported/Old', to: '/imported/import-0123456789abcdef', reason: 'collision', targetId: hex(4) }],
  losses: [
    { kind: 'unresolvedLinks', ref: 'link/a', diagnosticId: null, subjects: [GUIDE], action: 'inert-link', count: 1 },
    { kind: 'unresolvedLinks', ref: 'link/b', diagnosticId: null, subjects: [FAQ], action: 'inert-link', count: 1 },
    { kind: 'emptyBodies', ref: 'revision/r5', diagnosticId: null, subjects: [FAQ], action: 'accept-empty-body', count: 1 },
  ],
  planDigest: '0123456789abcdef'.repeat(4),
});

const EXCEPT_REF = 'link/derived%3A0d102a713e5ae313a1502d7dfc234dd5cbf591ce2fa3dd76cdf1988e28a51f7d';
const pendingLink = (at: number) => ({
  code: 'link-decision-missing' as const,
  refs: [at === 0 ? (EXCEPT_REF as never) : (`link/z${at}` as never)],
  targetIds: [],
  decisionKind: 'unresolvedLinks' as const,
  subjects: [GUIDE],
});
const decisionsExample = emptyReport({
  state: 'decisions-missing',
  counts: counts({ peopleCreate: 2, rolesCreate: 1, pageOrdinary: 2, pagePortal: 1, revisionsSelected: 5, attachments: 1 }),
  issues: [
    ...Array.from({ length: 28 }, (_, i) => pendingLink(i)),
    { code: 'empty-body-decision', refs: ['revision/r5'], targetIds: [], decisionKind: 'emptyBodies', subjects: [FAQ] },
  ],
  linkItems: [{ ref: EXCEPT_REF as never, revision: 'revision/r1', subject: GUIDE, location: { start: 0, end: 7, unit: 'utf16' }, text: 'x' }],
});

const unusableExample = emptyReport({
  state: 'target-unusable',
  counts: counts({}),
  issues: [
    { code: 'prefix-occupied', refs: [], targetIds: [hex(1)], subjects: [{ ...FAQ, title: null }] },
    { code: 'target-not-ready', refs: [], targetIds: [], reason: 'pending', observed: 1, subjects: [] },
  ],
});

describe('target plan: report text (AC-21)', () => {
  it.each([
    ['ready', readyExample],
    ['decisions-missing', decisionsExample],
    ['target-unusable', unusableExample],
  ] as const)('prints the %s example in both languages', (_name, report) => {
    expect(formatImportPlanReport(report, 'ja')).toMatchSnapshot('ja');
    expect(formatImportPlanReport(report, 'en')).toMatchSnapshot('en');
  });

  it('matches the examples of the specification line by line', () => {
    expect(formatImportPlanReport(readyExample, 'ja').split('\n')).toEqual([
      '取り込む計画ができました。まだ何も書き込んでいません。',
      '',
      '作るもの (取り込み先 /imported)',
      '  ページ 3 (うちポータル 1)、バージョン 5、添付 1',
      '  ユーザー 2、ロール 1、所属 2',
      '  今ある wiki のユーザー 1、ロール 1 をそのまま使います。所属 1 はすでにあります',
      '',
      '既にある wiki への影響',
      '  今あるページで権限が増える可能性がある人 (1 件)',
      '    aya: /handbook/ で編集できる (ロール Editors)',
      '',
      '読める人',
      '  元の閲覧範囲と違う形で取り込むもの (1 件)',
      '    添付の権限を置き換える (1 件): /imported/Guide (Guide) の添付',
      '      元の範囲: 全員は読めない、ロール Editors は読める',
      '      取り込み後: 全員は読める',
      '',
      '補うもの・失われるもの',
      '  行き先の分からないリンク 2 件を文字にします: /imported/Guide (Guide) と /imported/FAQ (FAQ)',
      '  本文が空のバージョン 1 件には説明を入れます: /imported/FAQ (FAQ)',
      '  名前か置き場所を変えるもの (1 件)',
      '    /imported/Old → /imported/import-0123456789abcdef (Guide、同じ名前のページがあるため)',
      '',
      '1 件ずつの一覧は --json の報告で確かめられます。',
      'この内容で取り込むときは、次の SHA-256 を指定します。',
      `計画の SHA-256: ${'0123456789abcdef'.repeat(4)}`,
    ]);
    expect(formatImportPlanReport(readyExample, 'en').split('\n')).toEqual([
      'The import plan is ready. Nothing has been written yet.',
      '',
      'What is created (destination /imported)',
      '  3 pages (1 portal), 5 revisions, 1 attachment',
      '  2 users, 1 role, 2 memberships',
      '  Uses 1 existing user and 1 existing role. 1 membership already exists',
      '',
      'Effect on your existing wiki',
      '  People who may gain access to existing pages (1)',
      '    aya: can edit /handbook/ (role Editors)',
      '',
      'Who can read',
      '  Imported with access that differs from the source (1)',
      '    attachment access is replaced (1 item): attachment of /imported/Guide (Guide)',
      '      Source: everyone cannot read, the role Editors can read',
      '      After import: everyone can read',
      '',
      'Filled in or lost',
      '  2 links with no known target become text: /imported/Guide (Guide) and /imported/FAQ (FAQ)',
      '  A note is added to 1 empty revision: /imported/FAQ (FAQ)',
      '  Renamed or moved (1)',
      '    /imported/Old → /imported/import-0123456789abcdef (Guide, duplicate page name)',
      '',
      'See the --json report for every item.',
      'To import exactly this, give the SHA-256 below.',
      `Plan SHA-256: ${'0123456789abcdef'.repeat(4)}`,
    ]);
    expect(formatImportPlanReport(decisionsExample, 'ja').split('\n')).toEqual([
      '取り込む計画はまだできていません。決めることがあります。何も書き込んでいません。',
      '',
      '分かっていること (取り込み先 /imported)',
      '  ページ 3 (うちポータル 1)、バージョン 5、添付 1',
      '  ユーザー 2、ロール 1、所属 未定',
      '',
      '既にある wiki への影響',
      '  今分かっている範囲では、ありません',
      '',
      '決めること',
      '  つなぎ先が分からないリンク 28 件: /imported/Guide (Guide) に 28 件',
      '    "unresolvedLinks": "text" で、リンクを文字にします',
      '  本文が空のバージョン 1 件: /imported/FAQ (FAQ) に 1 件',
      '    "emptyBodies": "note" で、空のバージョンに説明を入れます',
      '  対応付けファイルに次を足して、もう一度計画してください (すでに "accept" があるときは、中身を足してください)',
      '  "accept": {"unresolvedLinks":"text","emptyBodies":"note"}',
      '',
      '1 件ずつの一覧 (リンクの文字と場所) は --json の報告で確かめられます。',
    ]);
    expect(formatImportPlanReport(decisionsExample, 'en').split('\n')).toEqual([
      'The import plan is not ready: some things need your decision. Nothing has been written.',
      '',
      'What is known (destination /imported)',
      '  3 pages (1 portal), 5 revisions, 1 attachment',
      '  2 users, 1 role, unknown memberships',
      '',
      'Effect on your existing wiki',
      '  None found so far',
      '',
      'To decide',
      '  28 links whose target is unknown: 28 on /imported/Guide (Guide)',
      '    "unresolvedLinks": "text" turns the links into text',
      '  1 revision without text: 1 on /imported/FAQ (FAQ)',
      '    "emptyBodies": "note" adds a note to the empty revisions',
      '  Add this to the mapping file and plan again (if it already has "accept", add these entries to it)',
      '  "accept": {"unresolvedLinks":"text","emptyBodies":"note"}',
      '',
      'See the --json report for every item with its link text and place.',
    ]);
    expect(formatImportPlanReport(unusableExample, 'ja').split('\n')).toEqual([
      'この wiki には、今は取り込めません。何も書き込んでいません。',
      '',
      '分かっていること (取り込み先 /imported)',
      '  取り込み元: ページ 3、バージョン 5、添付 1',
      '  作る数と、既にある wiki への影響は、まだ分かりません',
      '',
      '直すこと',
      '  取り込み先に、すでにページがあります。対応付けファイルの "prefix" を、まだページの無い階層に変えてください (例: "prefix": "/imported-new")',
      '    対象 (1 件): /imported/FAQ',
      '  終わっていない権限の変更が 1 件あります。管理者が wiki を保守停止して、権限の復旧手順で解消してください',
      '',
      '今の対応付けファイルは、そのまま使えます。新しい計画は作っていません。',
    ]);
    expect(formatImportPlanReport(unusableExample, 'en').split('\n')).toEqual([
      'This wiki cannot receive the import right now. Nothing has been written.',
      '',
      'What is known (destination /imported)',
      '  Source: 3 pages, 5 revisions, 1 attachment',
      '  What would be created, and the effect on your existing wiki, are not known yet',
      '',
      'To fix',
      '  There are already pages at the destination. Change "prefix" in the mapping file to a path with no pages (example: "prefix": "/imported-new")',
      '    Affected (1): /imported/FAQ',
      '  Unfinished permission changes: 1. Have an administrator stop the wiki for maintenance and resolve them with the recovery procedure',
      '',
      'You can keep your mapping file as it is. No new plan was made.',
    ]);
  });

  it('keeps at most 20 pages in the text and every item in the report', async () => {
    const losses = Array.from({ length: 25 }, (_, i) => ({
      kind: 'unresolvedLinks' as const,
      ref: `link/l${i}` as never,
      diagnosticId: null,
      subjects: [page(`page/p${String(i).padStart(2, '0')}`, `/imported/x${i}`, `x${i}`)],
      action: 'inert-link',
      count: 1,
    }));
    const text = formatImportPlanReport({ ...readyExample, losses }, 'en');
    expect(text).toContain('and 5 more pages');
    expect(text).not.toContain('/imported/x20');
  });

  it('completes the plan with the suggested accept added to the mapping file, and suggests no link to stop', async () => {
    const bundle = await bundleOf({ p1: '[x](/x)\n'.repeat(28), p2: '' });
    const first = await planOf(bundle);
    const text = formatImportPlanReport(reportOf(first), 'en');
    const line = text.split('\n').find((candidate) => candidate.trim().startsWith('"accept"'));
    const accept = JSON.parse(`{${line}}`) as Partial<ImportMappingFile>;
    expect(text).not.toContain('"except"');
    expect((await planOf(bundle, { mapping: accept })).kind).toBe('ready');
  });

  it('keeps the message of a failed target read out of the report', async () => {
    const state = fakeTarget();
    const result = await planImportTarget(
      {
        bundleDir: (await bundleOf()).dir,
        mappingFile: await writeMapping(root, (await bundleOf()).bundleDigest),
        target: {
          ...readerOf(state),
          readPeople: async () => {
            throw new Error('sentinel-driver');
          },
        },
      },
      stubProviders(),
      { ids: fixedIds() },
    );
    expect(pick(issuesOf(result))).toContainEqual({ code: 'target-not-ready', reason: 'read-failure' });
    const report = reportOf(result);
    for (const output of [JSON.stringify(report), formatImportPlanReport(report, 'ja'), formatImportPlanReport(report, 'en')]) {
      expect(output).not.toContain('sentinel-driver');
    }
  });

  it('shows link text only when it is not an address', () => {
    const textOf = (expectedText: string, raw: string, type: 'source' | 'external' = 'source') =>
      linkItemText({
        kind: 'link',
        ref: ref('link', 'l'),
        revision: ref('revision', 'r'),
        location: { start: 0, end: expectedText.length, unit: 'utf16' },
        expectedText,
        destination: { raw, query: null, fragment: null },
        classification: type === 'source' ? { type, ref: ref('page', 'p') } : { type, url: raw },
      });
    expect(textOf('[a label](/x)', '/x')).toBe('a label');
    expect(textOf('![pic](/x)', '/x')).toBe('pic');
    expect(textOf('[![img alt](/x)](/y)', '/y')).toBe('img alt');
    // A reference definition, an HTML link, a wiki link and an autolink show nothing of their own.
    expect(textOf('[id]: /x', '/x')).toBeNull();
    expect(textOf('href="/x"', '/x')).toBeNull();
    expect(textOf('[[/x]]', '/x')).toBeNull();
    expect(textOf('https://a.invalid/x', 'https://a.invalid/x', 'external')).toBeNull();
    expect(textOf('[/x](/x)', '/x')).toBeNull();
    expect(textOf('[see /x](/x)', '/x')).toBeNull();
    expect(textOf('[see http://a.invalid](/x)', '/x')).toBeNull();
    expect(textOf('[me@a.invalid](/x)', '/x')).toBeNull();
  });

  it('keeps bodies, destinations and addresses out of the report and errors', async () => {
    const bundle = await bundleOf({ p2: 'sentinel-body-words [s](/sentinel-destination) see alice.sentinel@example.invalid' });
    const result = await planOf(bundle);
    const json = JSON.stringify(reportOf(result));
    for (const sentinel of ['sentinel-body-words', 'sentinel-destination', 'alice.sentinel']) expect(json).not.toContain(sentinel);
    for (const language of ['ja', 'en'] as const) {
      const text = formatImportPlanReport(reportOf(result), language);
      for (const sentinel of ['sentinel-body-words', 'sentinel-destination', 'alice.sentinel']) expect(text).not.toContain(sentinel);
    }
  });

  it('guides a blocked conversion to the original text, and names the mapping reference that is missing', async () => {
    const reference = await planOf(await bundleOf(), { mapping: { rootPage: 'page/none' } });
    expect(issuesOf(reference)).toEqual([
      expect.objectContaining({ code: 'mapping-ref-invalid', field: 'rootPage', subjects: [expect.objectContaining({ ref: 'page/none' })] }),
    ]);
    const blocked = (originalBodyAvailable: boolean, reason = 'body-too-large') => ({
      code: 'preparation-rejected' as const,
      reason,
      refs: ['revision/p1-1' as never],
      targetIds: [],
      observed: 9,
      limit: 8,
      originalBodyAvailable,
      subjects: [GUIDE],
    });
    const report = emptyReport({ state: 'target-unusable', counts: counts({}), issues: [blocked(true, 'body-rewrite-mismatch'), blocked(false)] });
    expect(formatImportPlanReport(report, 'ja')).toContain('{"ref":"revision/p1-1","action":"original"}');
    expect(formatImportPlanReport(report, 'ja')).toContain('元の文章をそのまま載せる形でも上限を超える');
    expect(formatImportPlanReport(report, 'en')).toContain('This revision exceeds the limit even with its original text.');
    const several = emptyReport({
      state: 'decisions-missing',
      counts: counts({}),
      issues: [blocked(true), { ...blocked(true), refs: ['revision/p2-0' as never] }],
    });
    expect(formatImportPlanReport(several, 'en').match(/"action":"original"/g)).toHaveLength(2);
  });

  it('counts revisions with original text and future dates', async () => {
    const future = revisionOf('p2', 0, true, 'two');
    const spec = specOf({ p2History: 'same-as-page' });
    const records = spec.records.map((record) =>
      record.ref === future.ref ? { ...record, date: '2027-01-01T00:00:00.000Z', dateKnown: true } : record,
    ) as ImportRecord[];
    const dir = freshDir('future');
    const { bundleDigest } = await sealSpec(dir, { ...spec, records });
    const result = await planOf({ dir, bundleDigest }, { mapping: { except: [{ ref: 'revision/p1-1', action: 'original' }] } });
    const report = reportOf(result);
    expect(readyOf(result).executionAt).toBe(EXECUTION_AT);
    expect(report.losses).toContainEqual(expect.objectContaining({ kind: 'futureDate', count: 1 }));
    expect(report.losses).toContainEqual(expect.objectContaining({ kind: 'originalBody', action: 'keep-original' }));
    expect(formatImportPlanReport(report, 'ja')).toContain('元の文章のまま取り込むバージョン 1 件。');
    expect(formatImportPlanReport(report, 'en')).toContain('1 revision is imported with its original text.');
    expect(formatImportPlanReport(report, 'ja')).toContain('日時不明');
    expect(formatImportPlanReport(report, 'en')).toContain('unknown date');
  });

  it('shows the access changes of attachments and past revisions with unknown ranges in both languages', async () => {
    const report = {
      ...readyExample,
      ...packAccessValues([
        { ...readyRows[0], subject: 'revision/r1' as never, action: 'narrow-history-access' as const, before: null, diagnosticIds: ['history-access:p'] },
      ]),
    };
    const ja = formatImportPlanReport(report, 'ja');
    expect(ja).toContain(
      '過去のバージョンの権限を狭める (1 件): /imported/Guide (Guide) の過去のバージョン\n      元の範囲: 分からない\n      取り込み後: 全員は読める',
    );
    expect(formatImportPlanReport(report, 'en')).toContain(
      'access to earlier revisions is narrowed (1 item): earlier revision of /imported/Guide (Guide)\n      Source: unknown\n      After import: everyone can read',
    );
    for (const text of [ja, formatImportPlanReport(report, 'en')]) expect(text).not.toContain('history-access:p');
  });
});

describe('target plan: access values in the plan and the report (AC-14, AC-21, AC-22)', () => {
  let bundle: Bundle;
  beforeAll(async () => {
    bundle = await bundleOf();
  });

  it('refuses a row naming a digest that no list holds', async () => {
    const result = await planOf(bundle, {
      access: {
        ...RICH,
        raw: (value) => ({ ...value, accessChanges: value.accessChanges.map((change) => ({ ...change, after: digestOf('missing') })) }),
      },
    });
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'preparation-rejected', reason: 'contribution-incomplete' }));
  });

  it('refuses a value whose digest does not match it', async () => {
    const result = await planOf(bundle, {
      access: {
        ...RICH,
        raw: (value) => ({ ...value, accessAfters: value.accessAfters.map((entry) => ({ ...entry, value: { ...entry.value, everyone: 'manage' as const } })) }),
      },
    });
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'preparation-rejected', reason: 'contribution-incomplete' }));
  });

  it('takes an address out of the value list of the report only, keeping the plan and the digests', async () => {
    const named = { principal: 'role' as const, targetId: hex(5), ref: null, name: 'a@example.invalid', level: 'read' as const };
    const result = await planOf(bundle, {
      access: {
        ...RICH,
        edit: (value) => {
          const changed = structuredClone(value);
          changed.accessChanges[0].after = { ...changed.accessChanges[0].after, principals: [named] };
          return changed;
        },
      },
    });
    const plan = readyOf(result);
    const report = reportOf(result);
    expect(report.accessAfters.flatMap((entry) => entry.value.principals.map((principal) => principal.name))).toEqual(['']);
    expect(plan.permissions.value.accessAfters.flatMap((entry) => entry.value.principals.map((principal) => principal.name))).toEqual([named.name]);
    expect(report.accessAfters.map((entry) => entry.digest)).toEqual(plan.permissions.value.accessAfters.map((entry) => entry.digest));
    expect(report.accessChanges).toEqual(plan.permissions.value.accessChanges);
  });

  it('shows the access lines before the digest of a ready plan', () => {
    const report = emptyReport({
      ...readyExample,
      access: {
        summary: {
          steward: { roleId: hex(0xa0), name: 'Migration Managers', stateRevision: null, membership: 'explicit', protected: false },
          groups: [],
          decisions: [],
          syntheticRoles: [],
          existingIncreases: [],
        },
        changes: [],
        accessBefores: [],
        accessAfters: [],
        activationIncreases: [{ userId: hex(2), name: 'taro', pages: [] }],
        pending: [],
        levelDifferences: [],
        existingRoleAccess: [],
      },
    });
    for (const language of ['ja', 'en'] as const) {
      const text = formatImportPlanReport(report, language);
      const fixed = language === 'ja' ? 'この人たちは、アカウントが有効になるまでは' : 'These people cannot open these pages';
      expect(text.indexOf(fixed)).toBeGreaterThan(-1);
      expect(text.indexOf(fixed)).toBeLessThan(text.indexOf(report.planDigest as string));
      expect(text.trimEnd().endsWith(report.planDigest as string)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Sealed values the plan must keep
// ---------------------------------------------------------------------------------------------

describe('target plan: the before of a past revision (AC-18)', () => {
  const narrowing = (before: unknown): AccessOptions => ({
    edit: (value) => {
      const changed = structuredClone(value);
      changed.accessChanges.push({
        ...changed.accessChanges[0],
        subject: 'revision/p1-0',
        page: 'page/p1',
        action: 'narrow-history-access',
        diagnosticIds: [],
        before: before as never,
      });
      return changed;
    },
  });

  it('is the recorded value, unknown staying null, not the policy of the page', async () => {
    const bundle = await bundleOf({ p1History: 'unknown', p1OldAccess: 'unrecorded' });
    const plan = readyOf(await planOf(bundle, { access: narrowing(null) }));
    expect(plan.permissions.value.accessChanges.find((change) => change.subject === 'revision/p1-0')?.before).toBeNull();
    const copied = await planOf(bundle, { access: narrowing(readers()) });
    expect(pick(issuesOf(copied))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-incomplete' }]);
  });
});

describe('target plan: a re-check that did not finish (AC-22)', () => {
  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf();
    plan = readyOf(await planOf(bundle));
  });

  it.each(['access', 'attachments', 'bodies'] as const)('is not a match when %s stops without naming an issue', async (name) => {
    const providers = stubProviders();
    providers[name].plan = async () => ({ kind: 'issues', issues: [], complete: false });
    const result = await recheckImportPlan({
      bundleDir: bundle.dir,
      plan,
      expectedDigest: digestImportPlan(plan),
      target: readerOf(fakeTarget()),
      providers,
    });
    expect(result.kind).toBe('changed');
    if (result.kind !== 'changed') return;
    expect(result.report.complete).toBe(false);
    expect(pick(result.report.issues)).toEqual([{ code: 'preparation-rejected', reason: 'contribution-incomplete', field: name }]);
  });
});

/** Both the write of a plan and its re-check must refuse it, naming \`field\`. */
async function expectRefused(bundle: Bundle, plan: ImportPlan, field: 'decisions' | 'records', providers: ImportPlanProviders = stubProviders()) {
  await expect(writeImportPlan(plan, path.join(root, `refused-${++serial}.json`), bundle.dir, providers)).rejects.toMatchObject({
    code: 'plan-io-invalid',
    context: { field },
  });
  const result = await recheckImportPlan({
    bundleDir: bundle.dir,
    plan,
    expectedDigest: digestImportPlan(plan),
    target: readerOf(fakeTarget()),
    providers,
  });
  expect(result.kind === 'changed' && result.report.issues.map((issue) => issue.field)).toContain(field);
}

/** Both the write of a plan and its re-check accept it. */
async function expectAccepted(bundle: Bundle, plan: ImportPlan, providers: ImportPlanProviders = stubProviders()) {
  await writeImportPlan(plan, path.join(root, `accepted-${++serial}.json`), bundle.dir, providers);
  const recheck = await recheckImportPlan({
    bundleDir: bundle.dir,
    plan,
    expectedDigest: digestImportPlan(plan),
    target: readerOf(fakeTarget()),
    providers,
  });
  expect(recheck).toEqual({ kind: 'matches' });
}

/** A digest that agrees with the other fields of a tampered row, so that only the records can tell it is wrong. */
const signed = (bundle: Bundle, row: PlanDecision, evidence: Parameters<typeof computePlanDecisionScopeDigest>[4]): PlanDecision => ({
  ...row,
  scopeDigest: computePlanDecisionScopeDigest(bundle.bundleDigest, row.subject, row.ref, row.action, evidence),
});

const without = (plan: ImportPlan, id: string): ImportPlan => ({ ...plan, decisions: plan.decisions.filter((decision) => decision.id !== id) });
const replaced = (plan: ImportPlan, id: string, row: PlanDecision): ImportPlan => ({
  ...plan,
  decisions: plan.decisions.map((decision) => (decision.id === id ? row : decision)),
});

describe('target plan: decisions against the sealed records (AC-19, AC-22)', () => {
  const macro = note('macro:p1-1', {
    subject: 'body-conversion',
    scope: 'entity',
    information: 'transformed',
    disposition: 'requires-decision',
    sourceRef: ref('revision', 'p1-1'),
    sourceLocation: 'here',
    conversion: { kind: 'static', policy: 'p' },
  });
  const macroEvidence = ['macro:p1-1', 'entity', 'revision/p1-1', null, digestOf('here'), digestOf('p')];

  it('refuses a loss row whose action or record was changed, and an added one', async () => {
    const bundle = await bundleOf({ records: [macro] });
    const plan = readyOf(await planOf(bundle, { mapping: { accept: { conversionLosses: 'accept' } } }));
    const row = plan.decisions.find((decision) => decision.id === 'macro:p1-1') as PlanDecision;
    // The evidence the test signs with is the one the planner used.
    expect(signed(bundle, row, macroEvidence)).toEqual(row);
    await expectRefused(bundle, replaced(plan, row.id, signed(bundle, { ...row, action: 'accept-loss' }, macroEvidence)), 'decisions');
    await expectRefused(bundle, replaced(plan, row.id, signed(bundle, { ...row, ref: 'revision/p2-0' }, macroEvidence)), 'decisions');
    const extra = signed(bundle, { ...row, id: 'extra' }, null);
    await expectRefused(bundle, { ...plan, decisions: [...plan.decisions, extra] }, 'decisions');
  });

  it('refuses a missing or a changed author row', async () => {
    const bundle = await bundleOf({ p2Creator: null });
    const plan = readyOf(await planOf(bundle, { mapping: { accept: { missingAuthors: 'person/bob' } } }));
    const row = plan.decisions.find((decision) => decision.subject === 'author') as PlanDecision;
    await expectAccepted(bundle, plan);
    await expectRefused(bundle, without(plan, row.id), 'decisions');
    const other = signed(bundle, { ...row, person: 'person/alice' }, ['person/alice']);
    await expectRefused(bundle, replaced(plan, row.id, other), 'decisions');
  });

  it('refuses a missing parent row that only its loss row stands in for', async () => {
    const bundle = await bundleOf({ p2ParentLoss: true });
    const plan = readyOf(await planOf(bundle, { mapping: { accept: { missingParents: 'root', conversionLosses: 'accept' } } }));
    await expectAccepted(bundle, plan);
    await expectRefused(bundle, without(plan, 'diagnostic:page/p2:accept-missing-parent'), 'decisions');
  });

  it('refuses a missing row of a decision taken at extraction', async () => {
    const parent = freshDir('api-rows');
    await fs.mkdir(parent);
    const built = await buildApiStyleBundle(parent);
    const bundle = { dir: built.dir, bundleDigest: built.bundleDigest };
    const accept = {
      unresolvedLinks: 'text' as const,
      lostFragments: 'drop' as const,
      missingAuthors: 'missing-person' as const,
      conversionLosses: 'accept' as const,
      omittedData: 'accept' as const,
      sourceAddresses: 'keep' as const,
    };
    const plan = readyOf(await planOf(bundle, { mapping: { accept } }));
    const row = plan.decisions.find((decision) => decision.subject === 'extraction') as PlanDecision;
    await expectAccepted(bundle, plan);
    await expectRefused(bundle, without(plan, row.id), 'decisions');
  });

  /** A link used as an image, a heading the target page does not have, and an address that stays visible. */
  const foundLater = { p1: '![x](/p2) [two](/p2#nowhere)', p2: '[<span title="/p1">x</span>](/p1)' };

  it('accepts the rows only the body check can find, and refuses them for another revision or digest', async () => {
    const bundle = await bundleOf(foundLater);
    const mapping = {
      accept: { unresolvedLinks: 'text' as const, lostFragments: 'drop' as const },
      except: [{ ref: 'revision/p2-0' as const, action: 'keep' as const }],
    };
    const currentOnly: AccessOptions = { choice: (page) => (page === 'page/p1' ? 'current-only' : 'all') };
    const plan = readyOf(await planOf(bundle, { mapping, access: currentOnly }));
    const inert = plan.decisions.find((decision) => decision.action === 'inert-link') as PlanDecision;
    const dropped = plan.decisions.find((decision) => decision.action === 'drop-fragment') as PlanDecision;
    const address = plan.decisions.find((decision) => decision.subject === 'source-address') as PlanDecision;
    const providers = stubProviders(currentOnly);
    await expectAccepted(bundle, plan, providers);

    // The link of the past revision, which is not imported.
    const excluded = plan.links.find((link) => link.revision === 'revision/p1-0')?.ref as BundleRef<'link'>;
    for (const row of [inert, dropped]) {
      await expectRefused(bundle, replaced(plan, row.id, { ...row, ref: excluded }), 'decisions', providers);
      await expectRefused(bundle, replaced(plan, row.id, { ...row, scopeDigest: digestOf('forged') }), 'decisions', providers);
    }
    await expectRefused(bundle, replaced(plan, address.id, { ...address, ref: 'revision/p1-0' }), 'decisions', providers);
    await expectRefused(bundle, replaced(plan, address.id, { ...address, scopeDigest: digestOf('forged') }), 'decisions', providers);
  });

  it('accepts the inert links of a revision kept as its original text, and refuses one missing', async () => {
    const bundle = await bundleOf({ p1: '[two](/p2) [x](/x)' });
    const plan = readyOf(await planOf(bundle, { mapping: { except: [{ ref: 'revision/p1-1', action: 'original' }] } }));
    await expectAccepted(bundle, plan);
    const inert = plan.decisions.find((decision) => decision.action === 'inert-link') as PlanDecision;
    await expectRefused(bundle, without(plan, inert.id), 'decisions');
  });
});

describe('target plan: records against the sealed bundle (AC-18, AC-22)', () => {
  const restepped = (plan: ImportPlan): ImportPlan => {
    const steps = buildImportSteps(plan);
    return { ...plan, steps, counts: { ...plan.counts, steps: steps.length } };
  };
  const currentOnly: AccessOptions = { choice: (page) => (page === 'page/p1' ? 'current-only' : 'all') };

  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf();
    plan = readyOf(await planOf(bundle));
  });

  const bobOf = () => plan.people.find((entry) => entry.ref === 'person/bob') as ImportPlan['people'][number];

  it('accepts the synthetic Role and membership of the access result, and the missing-author person', async () => {
    const rich = readyOf(await planOf(bundle, { access: RICH }));
    expect(rich.roles.map((role) => role.ref)).toContain(SYNTHETIC_ROLE);
    await expectAccepted(bundle, rich, stubProviders(RICH));
    const unauthored = await bundleOf({ author: { p1Old: null } });
    const withHelper = readyOf(await planOf(unauthored, { mapping: { accept: { missingAuthors: 'missing-person' } } }));
    expect(withHelper.people.map((entry) => entry.ref)).toContain('helper/person/missing-author');
    await expectAccepted(unauthored, withHelper);
  });

  it('refuses a person nobody sealed, and a sealed person left out', async () => {
    const bob = bobOf();
    if (bob.step.kind !== 'person.create') throw new Error('bob is created');
    const ghost = {
      ...bob,
      ref: 'person/ghost' as const,
      syntheticEmail: 'ghost@example.invalid',
      step: { ...bob.step, userId: hex(0xbad), auditOperationId: hex(0xbae) },
    } as ImportPlan['people'][number];
    const added = restepped({ ...plan, people: sortByRef([...plan.people, ghost]), counts: { ...plan.counts, peopleCreate: plan.counts.peopleCreate + 1 } });
    await expectRefused(bundle, added, 'records');
    const removed = restepped({ ...plan, people: plan.people.filter((entry) => entry !== bob) });
    await expectRefused(bundle, removed, 'records');
  });

  it('refuses a synthetic Role or membership the access result does not have', async () => {
    const role = plan.roles[0];
    if (role.step.kind !== 'role.create') throw new Error('the Role is created');
    const ghost = { ...role, ref: 'helper/role/ghost', step: { ...role.step, roleId: hex(0xbad), operationId: hex(0xbae) } } as ImportPlan['roles'][number];
    await expectRefused(bundle, restepped({ ...plan, roles: sortByRef([...plan.roles, ghost]) }), 'records');
    const membership = plan.memberships[0];
    const bob = bobOf();
    if (bob.step.kind !== 'person.create') throw new Error('bob is created');
    const extra: ImportPlan['memberships'][number] = {
      ...membership,
      ref: 'helper/membership/ghost',
      refs: [],
      personRefs: ['person/bob'],
      step: { ...membership.step, userId: bob.step.userId, operationId: hex(0xbaf) },
    };
    await expectRefused(bundle, restepped({ ...plan, memberships: [...plan.memberships, extra] }), 'records');
  });

  it('refuses a synthetic membership of a person the plan does not have', async () => {
    const { permissions } = plan;
    const value = { ...permissions.value, syntheticMemberships: [{ person: 'person/ghost' as const, role: 'role/r1' as const }] };
    await expectRefused(bundle, { ...plan, permissions: { ...permissions, value } }, 'records');
  });

  it('refuses a link moved to another revision, and an attachment moved to another page', async () => {
    const link = plan.links.find((entry) => entry.revision === 'revision/p1-1') as ImportPlan['links'][number];
    const moved = { ...plan, links: plan.links.map((entry) => (entry === link ? { ...entry, revision: 'revision/p2-0' as const } : entry)) };
    await expectRefused(bundle, moved, 'records');
    const p2 = plan.pages.find((entry) => entry.ref === 'page/p2') as ImportPlan['pages'][number];
    const attachments = plan.attachments.map((entry) => ({ ...entry, pageRef: p2.ref, pageId: p2.pageId }));
    await expectRefused(bundle, restepped({ ...plan, attachments }), 'records');
  });

  it('refuses a plan that drops the helper root', async () => {
    const helper = (ref: string) => ref === 'helper/root' || ref === 'helper/revision/root';
    const { permissions, preparation } = plan;
    const dropped = restepped({
      ...plan,
      pages: plan.pages.filter((entry) => !helper(entry.ref)).map((entry) => (entry.parent === 'helper/root' ? { ...entry, parent: null } : entry)),
      revisions: plan.revisions.filter((entry) => !helper(entry.ref)),
      decisions: plan.decisions.filter((decision) => decision.subject !== 'helper-author'),
      permissions: {
        ...permissions,
        value: { ...permissions.value, selectedRevisionRefs: permissions.value.selectedRevisionRefs.filter((ref) => !helper(ref)) },
      },
      preparation: { ...preparation, revisions: preparation.revisions.filter((entry) => !helper(entry.ref)) },
    });
    await expectRefused(bundle, dropped, 'records');
  });

  it('refuses a past revision published as the current one', async () => {
    const planned = readyOf(await planOf(bundle, { access: currentOnly }));
    const providers = stubProviders(currentOnly);
    await expectAccepted(bundle, planned, providers);
    const { permissions, preparation } = planned;
    const current = planned.revisions.find((entry) => entry.ref === 'revision/p1-1') as Extract<ImportPlan['revisions'][number], { selected: true }>;
    const revisions = planned.revisions.map((entry): ImportPlan['revisions'][number] => {
      if (entry.ref === 'revision/p1-0') return { ...current, ref: 'revision/p1-0', sourceOrdinal: 0 };
      if (entry.ref === 'revision/p1-1') return { ref: 'revision/p1-1', pageRef: current.pageRef, sourceOrdinal: 1, selected: false };
      return entry;
    });
    const rename = <T extends string>(ref: T): T => (ref === 'revision/p1-1' ? ('revision/p1-0' as T) : ref);
    const swapped: ImportPlan = {
      ...planned,
      revisions,
      links: planned.links.map((link) => ({
        ...link,
        disposition: link.revision === 'revision/p1-0' ? 'rewrite' : link.revision === 'revision/p1-1' ? 'excluded-revision' : link.disposition,
      })),
      permissions: { ...permissions, value: { ...permissions.value, selectedRevisionRefs: permissions.value.selectedRevisionRefs.map(rename) } },
      preparation: { ...preparation, revisions: sortByRef(preparation.revisions.map((entry) => ({ ...entry, ref: rename(entry.ref) }))) },
    };
    await expectRefused(bundle, restepped(swapped), 'records', providers);
  });
});

describe('target plan: the diagnostics of a history choice (AC-18)', () => {
  const second = note('history-access:p1-second', {
    subject: 'history-access',
    scope: 'entity',
    information: 'missing',
    disposition: 'requires-decision',
    sourceRef: ref('page', 'p1'),
  });

  it('names every history-access diagnostic of the page', async () => {
    const bundle = await bundleOf({ p1History: 'unknown', records: [second] });
    readyOf(await planOf(bundle));
    const partial = await planOf(bundle, {
      access: {
        edit: (value) => ({
          ...value,
          historySelections: value.historySelections.map((selection) =>
            selection.page === 'page/p1' ? { ...selection, diagnosticIds: ['history-access:p1'] } : selection,
          ),
        }),
      },
    });
    expect(pick(issuesOf(partial))).toEqual([{ code: 'preparation-rejected', reason: 'contribution-incomplete' }]);
  });
});

describe('target plan: the losses of the report (AC-21)', () => {
  const rows = (report: ImportPlanReport) => report.losses.map((loss) => [loss.kind, loss.ref, loss.diagnosticId, loss.action]);

  it('lists them by kind and reference, whatever order a provider answers in', async () => {
    const bundle = await bundleOf({ p1: '[<span title="/p2">x</span>](/p2)', p2: '[<span title="/p1">y</span>](/p1)' });
    const mapping = { accept: { sourceAddresses: 'keep' as const } };
    const bodies = stubBodies((value) => ({ ...value, revisions: [...value.revisions].reverse() }));
    const expected = [
      ['sourceAddresses', 'revision/p1-1', null, 'keep'],
      ['sourceAddresses', 'revision/p2-0', null, 'keep'],
    ];
    expect(rows(reportOf(await planOf(bundle, { mapping })))).toEqual(expected);
    expect(rows(reportOf(await planOf(bundle, { mapping, providers: { ...stubProviders(), bodies } })))).toEqual(expected);
  });

  it('lists the undecided ones in the same order whatever order the pages are sealed in', async () => {
    const spec = specOf({ p2History: 'same-as-page', p2Creator: null, records: [authorNote(ref('page', 'p1'))] });
    const records = spec.records.map((record) => (record.kind === 'page' ? { ...record, creator: null } : record)) as ImportRecord[];
    const pages = records.filter((record) => record.kind === 'page').reverse();
    const reordered = records.map((record) => (record.kind === 'page' ? (pages.shift() as ImportRecord) : record));
    for (const sealed of [records, reordered]) {
      const dir = freshDir('pages');
      const { bundleDigest } = await sealSpec(dir, { ...spec, records: sealed });
      expect(rows(reportOf(await planOf({ dir, bundleDigest })))).toEqual([
        ['missingAuthors', 'page/p1', 'author:page/p1', 'pending'],
        ['missingAuthors', 'page/p2', 'author:page/p2', 'pending'],
      ]);
    }
  });

  it('names a diagnostic only when the bundle has it', async () => {
    const bundle = await bundleOf({ p2ParentLoss: true });
    const report = reportOf(await planOf(bundle, { mapping: { accept: { missingParents: 'root', conversionLosses: 'accept' } } }));
    expect(rows(report)).toEqual([
      ['conversionLosses', 'page/p2', PARENT_LOSS, 'accept-loss'],
      ['missingParents', 'page/p2', null, 'accept-missing-parent'],
    ]);
  });
});

describe('target plan: authors and history choices against the sealed bundle (AC-18, AC-22)', () => {
  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf();
    plan = readyOf(await planOf(bundle));
  });

  /** Every record of the fixture names alice, so bob is a planned person who wrote none of them. */
  const bobId = () => {
    const step = plan.people.find((entry) => entry.ref === 'person/bob')?.step;
    if (step?.kind !== 'person.create') throw new Error('bob is created');
    return step.userId;
  };

  it.each<[string, (userId: string) => ImportPlan]>([
    ['the creator of a page', (userId) => ({ ...plan, pages: plan.pages.map((page) => (page.ref === 'page/p1' ? { ...page, creatorId: userId } : page)) })],
    [
      'the author of a revision',
      (userId) => ({
        ...plan,
        revisions: plan.revisions.map((revision) => (revision.ref === 'revision/p1-0' ? { ...revision, authorId: userId } : revision)),
      }),
    ],
    ['the author of an attachment', (userId) => ({ ...plan, attachments: plan.attachments.map((attachment) => ({ ...attachment, authorId: userId })) })],
    [
      'the last updater of a page',
      (userId) => ({ ...plan, pages: plan.pages.map((page) => (page.ref === 'page/p1' ? { ...page, lastUpdateUserId: userId } : page)) }),
    ],
  ])('refuses %s that is not the one of the record', async (_name, tamper) => {
    await expectRefused(bundle, tamper(bobId()), 'records');
  });

  it.each<[string, BundleRef<'page'>, Partial<AccessContribution['historySelections'][number]>]>([
    ['an approval of none for unknown history access', 'page/p2', { approval: 'none' }],
    ['a selection without the diagnostic of its page', 'page/p2', { diagnosticIds: [] }],
    ['a selection with the diagnostic of another page', 'page/p1', { diagnosticIds: ['history-access:p2'] }],
  ])('refuses %s', async (_name, pageRef, change) => {
    const { permissions } = plan;
    const historySelections = permissions.value.historySelections.map((selection) => (selection.page === pageRef ? { ...selection, ...change } : selection));
    expect(historySelections).not.toEqual(permissions.value.historySelections);
    await expectRefused(bundle, { ...plan, permissions: { ...permissions, value: { ...permissions.value, historySelections } } }, 'decisions');
  });
});

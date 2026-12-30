import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type ImportDiagnostic,
  type ImportRecord,
  type LinkEvidence,
  type LinkRecord,
  readManifest,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
} from '@crowi/import-contract';
import {
  type AccessOptions,
  bytes,
  digestOf,
  type FakeTarget,
  fakeTarget,
  fixedIds,
  hex,
  ORIGIN,
  readerOf,
  stubAccess,
  stubAttachments,
  writeMapping,
} from 'src/test/import-plan-fixtures';
import {
  BLOB,
  type BundleSpec,
  buildApiStyleBundle,
  buildFileStyleBundle,
  completePolicy,
  pageOf,
  ref,
  revisionOf,
  sealSpec,
} from '../../../../import-contract/src/__fixtures__/build-bundles';
import { linksOf } from '../../../../import-contract/src/__fixtures__/sources/shared';
import * as preparation from './body-preparation';
import { bodyProvider, createBodyInputBuilder, planImportBodies } from './body-provider';
import { digestImportPlan, writeImportPlan } from './plan-file';
import type { ImportMappingFile, ImportPlan, ImportPlanProviders, ImportPlanReport, PlanIssue, PlanResult, PreparationInput } from './plan-types';
import { planImportTarget, recheckImportPlan } from './target-plan';

const OLD = 'https://old.example.invalid';

type Bundle = { dir: string; bundleDigest: string };

let root: string;
let serial = 0;
const freshDir = (name: string) => path.join(root, `${name}-${++serial}`);

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'body-provider-')));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------------------------

/** The bodies of each page, oldest first; the last one is current. */
type Pages = Record<string, readonly string[]>;

const bundles = new Map<string, Promise<Bundle>>();

function specOf(pages: Pages): BundleSpec {
  const ids = Object.keys(pages);
  const answer = (address: string): LinkEvidence => {
    const [base] = address.split('#');
    const page = ids.find((id) => base === `/${id}` || base === `${OLD}/${id}`);
    if (page) return { type: 'source', candidates: [ref('page', page)] };
    if (base === 'alice' || base === 'bob') return { type: 'source', candidates: [ref('person', base)] };
    if (base === '/f1') return { type: 'source', candidates: [ref('attachment', 'f1')] };
    if (base.startsWith('https://')) return { type: 'external' };
    return { type: 'source', candidates: [] };
  };
  const person = (id: string): ImportRecord => ({
    kind: 'person',
    ref: ref('person', id),
    displayName: id,
    email: `${id}.sentinel@example.invalid`,
    username: id,
    missingAttributes: [],
  });
  const records: ImportRecord[] = [person('alice'), person('bob')];
  for (const [i, id] of ids.entries()) {
    const bodies = pages[id];
    records.push(pageOf(id, i === 0 ? null : ids[0], 'same-as-page', bodies.length - 1));
    bodies.forEach((body, ordinal) => {
      const revision = revisionOf(id, ordinal, ordinal === bodies.length - 1, body);
      const links = linksOf(revision, answer).sort((a, b) => a.link.location.start - b.link.location.start);
      records.push(revision, ...links.map(({ link }) => link), ...links.flatMap(({ diagnostic }) => (diagnostic ? [diagnostic] : [])));
    });
    records.push(completePolicy(ref('page', id)));
  }
  records.push(
    {
      kind: 'attachment',
      ref: ref('attachment', 'f1'),
      page: ref('page', ids[0]),
      author: ref('person', 'alice'),
      filename: 'f.bin',
      declaredMime: null,
      size: Buffer.byteLength(BLOB),
      sha256: digestOf(BLOB),
      accessCoverage: 'complete',
      accessEvidence: ['recorded'],
    },
    completePolicy(ref('attachment', 'f1')),
  );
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
    records,
  };
}

const bundleOf = (pages: Pages): Promise<Bundle> => {
  const key = JSON.stringify(pages);
  let bundle = bundles.get(key);
  if (!bundle) {
    const dir = freshDir('bundle');
    bundle = sealSpec(dir, specOf(pages)).then(({ bundleDigest }) => ({ dir, bundleDigest }));
    bundles.set(key, bundle);
  }
  return bundle;
};

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

type PlanArgs = { mapping?: Partial<ImportMappingFile>; state?: FakeTarget; access?: AccessOptions };

/** The providers, keeping every input the body provider was given. */
function providersOf(access?: AccessOptions) {
  const calls: PreparationInput[] = [];
  const bodies: NonNullable<ImportPlanProviders['bodies']> = {
    plan: (input) => {
      calls.push(input);
      return bodyProvider.plan(input);
    },
    parse: bodyProvider.parse,
  };
  return { providers: { access: stubAccess(access), attachments: stubAttachments(), bodies }, calls };
}

async function planOf(bundle: Bundle, args: PlanArgs = {}) {
  const state = args.state ?? fakeTarget();
  const { providers, calls } = providersOf(args.access);
  const mappingFile = await writeMapping(root, bundle.bundleDigest, args.mapping);
  const result = await planImportTarget({ bundleDir: bundle.dir, mappingFile, target: readerOf(state) }, providers, { ids: fixedIds() });
  return { result, providers, calls, state };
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

const revisionRef = (id: string) => `revision/${id}`;
const linksOfRevision = (plan: ImportPlan, id: string) => plan.links.filter((link) => link.revision === revisionRef(id));
const contributionOf = (plan: ImportPlan, id: string) => {
  const found = plan.preparation.revisions.find((item) => item.ref === revisionRef(id));
  if (!found) throw new Error(`no contribution for ${id}`);
  return found;
};
const anchorsOf = (plan: ImportPlan, id: string) => contributionOf(plan, id).fragments.map((fragment) => [fragment.anchorId, fragment.targetRevision]);

/** A recheck of the accepted plan; the providers that made it are reused. */
const recheck = (bundle: Bundle, plan: ImportPlan, state: FakeTarget, providers: ImportPlanProviders) =>
  recheckImportPlan({ bundleDir: bundle.dir, plan, expectedDigest: digestImportPlan(plan), target: readerOf(state), providers });

const writable = async (bundle: Bundle, plan: ImportPlan, providers: ImportPlanProviders) => {
  await writeImportPlan(plan, path.join(root, `plan-${++serial}.json`), bundle.dir, providers);
};

const summary = (issues: readonly PlanIssue[]) => issues.map(({ code, decisionKind, reason, refs }) => ({ code, decisionKind, reason, refs }));
const decisionsOf = (plan: ImportPlan, action: string) => plan.decisions.filter((decision) => decision.action === action);

// ---------------------------------------------------------------------------------------------
// AC-3
// ---------------------------------------------------------------------------------------------

describe('headings across revisions (AC-3)', () => {
  const pages: Pages = {
    p1: [
      '[past](/p2#手順)\n\n## 旧見出し\n\n[own](\\#旧見出し)\n',
      '## 概要\n\n[first](/p2#手順) [second](/p2#手順-1) [own](#概要) [naked](/p3#httpsoldexampleinvalidp2手順)\n',
    ],
    p2: ['## 手順\n\n本文\n\n## 手順\n\n[back](/p1#概要)\n'],
    p3: [`## ${OLD}/p2#手順\n`],
  };
  let bundle: Bundle;
  beforeAll(async () => {
    bundle = await bundleOf(pages);
  });

  it('keeps every fragment whose heading exists, under the target ids', async () => {
    const { result, providers, state } = await planOf(bundle, { mapping: { accept: { lostFragments: 'drop' } } });
    const plan = readyOf(result);

    // Cross page (Japanese headings, duplicate names), and the same page.
    expect(anchorsOf(plan, 'p1-1').slice(0, 3)).toEqual([
      ['手順', revisionRef('p2-0')],
      ['手順-1', revisionRef('p2-0')],
      ['概要', revisionRef('p1-1')],
    ]);
    // From a past revision to another page, and `\#` written on the past revision's own heading, which the current one lacks.
    expect(anchorsOf(plan, 'p1-0')).toEqual([
      ['手順', revisionRef('p2-0')],
      ['旧見出し', revisionRef('p1-0')],
    ]);
    expect(anchorsOf(plan, 'p2-0')).toEqual([['概要', revisionRef('p1-1')]]);
    // A heading that holds a bare URL shows the new destination, so the id the source had is gone.
    expect(decisionsOf(plan, 'drop-fragment').map((decision) => decision.ref)).toEqual([linksOfRevision(plan, 'p1-1')[3].ref]);
    expect(await recheck(bundle, plan, state, providers)).toEqual({ kind: 'matches' });
    await writable(bundle, plan, providers);
  });

  it('asks for a decision only where the destination heading does not exist', async () => {
    const missing = await bundleOf({
      p1: ['[gone](/p2#無い) [own](#無い) [here](/p2#手順)\n\n## 概要\n', '## 概要\n'],
      p2: ['## 手順\n'],
    });
    const pending = await planOf(missing);
    const links = issuesOf(pending.result).map((issue) => issue.refs);
    expect(summary(issuesOf(pending.result)).map((issue) => [issue.code, issue.decisionKind])).toEqual([
      ['link-decision-missing', 'lostFragments'],
      ['link-decision-missing', 'lostFragments'],
    ]);
    expect(links.map((refs) => refs[1])).toEqual([revisionRef('p1-0'), revisionRef('p1-0')]);

    const { result, providers, state } = await planOf(missing, { mapping: { accept: { lostFragments: 'drop' } } });
    const plan = readyOf(result);
    expect(anchorsOf(plan, 'p1-0')).toEqual([['手順', revisionRef('p2-0')]]);
    expect(decisionsOf(plan, 'drop-fragment')).toHaveLength(2);
    expect(await recheck(missing, plan, state, providers)).toEqual({ kind: 'matches' });
  });

  it('decides nothing about a revision that is not imported, and does about a heading only an older one had', async () => {
    const excluded = await bundleOf({ p1: ['[dead](/p2#無い)\n', '[old](/p2#旧)\n'], p2: ['## 旧\n', '## 新\n'] });
    const pending = await planOf(excluded, { access: { choice: () => 'current-only' } });
    expect(summary(issuesOf(pending.result))).toEqual([
      { code: 'link-decision-missing', decisionKind: 'lostFragments', reason: undefined, refs: [expect.any(String), revisionRef('p1-1')] },
    ]);
    const plan = readyOf((await planOf(excluded, { access: { choice: () => 'current-only' }, mapping: { accept: { lostFragments: 'drop' } } })).result);
    expect(linksOfRevision(plan, 'p1-0').map((link) => link.disposition)).toEqual(['excluded-revision']);
  });

  it('follows a heading whose id moves with a renamed username', async () => {
    const renamed = await bundleOf({ p1: ['[memo](/p2#alice-メモ)\n'], p2: ['## @alice メモ\n'] });
    const state = fakeTarget();
    state.people = [{ userId: hex(5), username: 'carol', name: 'Carol', email: 'carol@example.invalid', status: 2, admin: false }];
    const plan = readyOf((await planOf(renamed, { state, mapping: { people: [{ person: ref('person', 'alice'), userId: hex(5) }] } })).result);
    expect(anchorsOf(plan, 'p1-0')).toEqual([['carol-メモ', revisionRef('p2-0')]]);
  });

  it('keeps the fragment into a revision that embeds a page, once both losses are approved', async () => {
    const embedded = await bundleOf({ p1: ['[go](/p2#手順)\n'], p2: ['## 手順\n\n<iframe src="/p1"></iframe>\n'] });
    const { result, providers, state } = await planOf(embedded, { mapping: { accept: { unresolvedLinks: 'text', lostFragments: 'drop' } } });
    const plan = readyOf(result);
    expect(anchorsOf(plan, 'p1-0')).toEqual([['手順', revisionRef('p2-0')]]);
    expect(decisionsOf(plan, 'drop-fragment')).toEqual([]);
    expect(await recheck(embedded, plan, state, providers)).toEqual({ kind: 'matches' });
  });

  it('keeps the provisional anchor when the target revision stops on a problem of its own', async () => {
    const stopped = await bundleOf({ p1: ['[go](/p2#手順)\n'], p2: [`## 手順\n\n[see **/p1**](/p1)\n`] });
    const { result } = await planOf(stopped);
    expect(summary(issuesOf(result))).toEqual([expect.objectContaining({ code: 'source-address-visible', refs: [revisionRef('p2-0')] })]);
  });

  it('asks no fragment decision while the target headings cannot be known', async () => {
    const unknown = await bundleOf({ p1: ['[go](/p2#手順)\n'], p2: ['## 手順\n\n<iframe src="/p1">x</iframe>\n'] });
    const { result } = await planOf(unknown, { mapping: { accept: { unresolvedLinks: 'text' } } });
    expect(summary(issuesOf(result))).toEqual([expect.objectContaining({ code: 'preparation-rejected', reason: 'body-rewrite-mismatch' })]);
    expect(reportOf(result).complete).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-34 and AC-35
// ---------------------------------------------------------------------------------------------

describe('refused places of one revision (AC-34, AC-35)', () => {
  const frames = '<iframe src="/p2"></iframe>\n\n'.repeat(4);
  let bundle: Bundle;
  beforeAll(async () => {
    bundle = await bundleOf({ p1: [frames], p2: ['## 手順\n'] });
  });

  it('reports all of four places in one report without approval', async () => {
    const { result, calls } = await planOf(bundle);
    expect(summary(issuesOf(result)).map(({ code, decisionKind }) => [code, decisionKind])).toEqual(
      Array.from({ length: 4 }, () => ['link-decision-missing', 'unresolvedLinks']),
    );
    expect(calls).toHaveLength(1);
  });

  it('becomes ready in two calls with approval, not after a provider failure', async () => {
    const { result, calls } = await planOf(bundle, { mapping: { accept: { unresolvedLinks: 'text' } } });
    expect(readyOf(result).links.map((link) => link.disposition)).toEqual(['inert', 'inert', 'inert', 'inert']);
    expect(calls).toHaveLength(2);
  });

  it('collects the address refusal and the frames of one revision in the same call', async () => {
    const mixed = await bundleOf({ p1: [`[see **/p2**](/p2)\n\n${'<iframe src="/p2"></iframe>\n\n'.repeat(3)}`], p2: ['x\n'] });
    const { result } = await planOf(mixed);
    expect(summary(issuesOf(result)).map(({ code }) => code)).toEqual([
      'link-decision-missing',
      'link-decision-missing',
      'link-decision-missing',
      'source-address-visible',
    ]);
  });

  it.each([
    ['without a fragment', '<iframe src="/p2"></iframe>\n'],
    ['with a fragment', '<iframe src="/p2#手順"></iframe>\n'],
    ['with a fragment that does not exist', '<iframe src="/p2#無い"></iframe>\n'],
  ])('imports an embedded page %s by accepting it or by an exception', async (_name, body) => {
    const framed = await bundleOf({ p1: [body], p2: ['## 手順\n'] });
    const accepted = await planOf(framed, { mapping: { accept: { unresolvedLinks: 'text' } } });
    const plan = readyOf(accepted.result);
    expect(plan.decisions.filter((decision) => decision.subject === 'link').map((decision) => decision.action)).toEqual(['inert-link']);
    expect(await recheck(framed, plan, accepted.state, accepted.providers)).toEqual({ kind: 'matches' });
    await writable(framed, plan, accepted.providers);

    const excepted = await planOf(framed, { mapping: { except: [{ ref: plan.links[0].ref, action: 'text' }] } });
    expect(readyOf(excepted.result).links[0].disposition).toBe('inert');
  });

  it('leaves a page used as an image to the planner and copies its treatment', async () => {
    const image = await bundleOf({ p1: ['![x](/p2)\n'], p2: ['y\n'] });
    const { result, providers, state } = await planOf(image, { mapping: { accept: { unresolvedLinks: 'text' } } });
    const plan = readyOf(result);
    expect(plan.links.map((link) => [link.disposition, link.diagnosticId !== null])).toEqual([['inert', true]]);
    expect(await recheck(image, plan, state, providers)).toEqual({ kind: 'matches' });
    await writable(image, plan, providers);
  });

  it('refuses a framed attachment whose fragment was dropped, without a second decision for the link', async () => {
    const attached = await bundleOf({ p1: ['<iframe src="/f1#a"></iframe>\n'] });
    const { result } = await planOf(attached, { mapping: { accept: { lostFragments: 'drop', unresolvedLinks: 'text' } } });
    expect(summary(issuesOf(result))).toEqual([expect.objectContaining({ code: 'preparation-rejected', reason: 'body-rewrite-mismatch' })]);
    expect(result.kind).not.toBe('ready');
  });
});

// ---------------------------------------------------------------------------------------------
// AC-22 and AC-33
// ---------------------------------------------------------------------------------------------

describe('issues (AC-22, AC-33)', () => {
  it('reports every revision that fails and prepares the others', async () => {
    const many = await bundleOf({
      p1: ['<iframe src="/p2"></iframe>\n', 'ok\n'],
      p2: ['<iframe src="/p1"></iframe>\n'],
      p3: ['<iframe src="/p1"></iframe>\n'],
    });
    const { result, calls } = await planOf(many);
    expect(
      issuesOf(result)
        .map((issue) => issue.refs[1])
        .sort(),
    ).toEqual([revisionRef('p1-0'), revisionRef('p2-0'), revisionRef('p3-0')]);
    expect(calls).toHaveLength(1);
  });

  it('maps each refusal to the plan issue of B7 and names no body, address or username', async () => {
    const secretive = await bundleOf({
      p1: [`SECRETMARK [see **${OLD}/p2**](${OLD}/p2)\n`, `SECRETMARK [x](/p2#無い)\n\n<iframe src="/p2#gone"></iframe>\n`],
      p2: ['## 手順\n'],
    });
    const { result, calls } = await planOf(secretive);
    const issues = issuesOf(result);
    expect(summary(issues).map(({ code, decisionKind }) => [code, decisionKind])).toEqual([
      ['link-decision-missing', 'unresolvedLinks'],
      ['link-decision-missing', 'lostFragments'],
      ['source-address-visible', 'sourceAddresses'],
    ]);
    expect(issues.every((issue) => (issue.decisionKind === 'sourceAddresses' ? issue.refs.length === 1 : issue.refs.length === 2))).toBe(true);
    const input = calls[0] as Extract<PreparationInput, { mode: 'plan' }>;

    // The same inputs through the provider itself: empty bodies and a tampered plan.
    const empty = await bundleOf({ p1: [''], p2: ['ok\n'] });
    const planned = await planOf(empty, { mapping: { accept: { emptyBodies: 'note' } } });
    const emptyInput = planned.calls[0] as Extract<PreparationInput, { mode: 'plan' }>;
    const undecided = await planImportBodies({ ...emptyInput, decisions: [] });
    expect(undecided).toMatchObject({ kind: 'issues', issues: [{ code: 'empty-body-decision', refs: [revisionRef('p1-0')] }] });

    const tampered = await planImportBodies({
      ...input,
      draft: { ...input.draft, links: input.draft.links.map((link) => ({ ...link, destinationDigest: digestOf('other') })) },
    });
    expect(tampered.kind === 'issues' && tampered.issues.map(({ code, reason }) => [code, reason])).toEqual(
      expect.arrayContaining([['preparation-rejected', 'body-input-mismatch']]),
    );

    const everything = JSON.stringify([issues, undecided, tampered]);
    for (const secret of ['SECRETMARK', 'old.example.invalid', 'sentinel', '"alice"']) expect(everything).not.toContain(secret);
  });

  it.each([
    ['preparation-rejected', 'ok\n'],
    ['link-decision-missing', '<iframe src="/p2"></iframe>\n'],
  ])('hands what the preparation reported on to the %s issue', async (code, body) => {
    const { calls } = await planOf(await bundleOf({ p1: [body], p2: ['ok\n'] }));
    const reported = { diagnosticId: 'diagnostic/d1', observed: 7, limit: 5, originalBodyAvailable: true } as const;
    const real = preparation.prepareImportedRevision;
    const spy = jest.spyOn(preparation, 'prepareImportedRevision').mockImplementation(async (input) => {
      const result = await real(input);
      const issue = result.kind === 'blocked' ? result.issue : { code: 'body-too-large' as const, revision: input.revisionPlan.ref };
      return { kind: 'blocked', issue: { ...issue, ...reported } };
    });
    try {
      const result = await planImportBodies(calls[0] as Extract<PreparationInput, { mode: 'plan' }>);
      expect(result.kind === 'issues' && result.issues[0]).toMatchObject({ code, ...reported });
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// AC-12, AC-19, AC-20
// ---------------------------------------------------------------------------------------------

describe('origins and re-check (AC-12, AC-19)', () => {
  const explicit = `${ORIGIN}:443`;
  const state = () => {
    const target = fakeTarget();
    target.facts = { ...target.facts, originInputs: { ...target.facts.originInputs, backlinkOrigins: [explicit, ORIGIN] } };
    return target;
  };
  let bundle: Bundle;
  let planned: Awaited<ReturnType<typeof planOf>>;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf({ p1: ['[two](/p2) [web](https://example.invalid/)\n'], p2: ['two\n'] });
    planned = await planOf(bundle, { state: state() });
    plan = readyOf(planned.result);
  });

  it('keeps the spelling and order of the backlink origins in plan and recheck', async () => {
    const expected = sha256Hex(bytes([explicit, ORIGIN]));
    expect(plan.preparation.revisions.map((item) => item.backlinkOriginsSha256)).toEqual(plan.preparation.revisions.map(() => expected));
    expect(await recheck(bundle, plan, state(), planned.providers)).toEqual({ kind: 'matches' });
  });

  it('notices a changed contribution and a changed spelling of an origin', async () => {
    const changed: ImportPlan = {
      ...plan,
      preparation: {
        ...plan.preparation,
        revisions: plan.preparation.revisions.map((item, i) => (i === 0 ? { ...item, metaSha256: digestOf('other') } : item)),
      },
    };
    const result = await recheck(bundle, changed, state(), planned.providers);
    expect(result.kind === 'changed' && result.report.issues.map((issue) => issue.field)).toEqual(['revisions']);

    const respelled = state();
    respelled.facts = { ...respelled.facts, originInputs: { ...respelled.facts.originInputs, backlinkOrigins: [ORIGIN, ORIGIN] } };
    const input = planned.calls[0] as Extract<PreparationInput, { mode: 'plan' }>;
    expect(
      await planImportBodies({
        mode: 'recheck',
        accepted: plan,
        bundle: input.bundle,
        access: plan.permissions,
        decisions: plan.decisions,
        target: readerOf(respelled),
      }),
    ).toEqual({
      kind: 'issues',
      issues: [expect.objectContaining({ code: 'target-changed', field: 'originInputs' })],
      complete: false,
    });
  });
});

describe('the validator fixtures (AC-20)', () => {
  it.each(['api', 'file'] as const)('plans a %s-style bundle and re-checks it', async (style) => {
    const parent = freshDir(style);
    await fs.mkdir(parent);
    const built = style === 'api' ? await buildApiStyleBundle(parent) : await buildFileStyleBundle(parent);
    const { result, providers, state } = await planOf(built, {
      mapping: {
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
      },
    });
    const plan = readyOf(result);
    expect(await recheck(built, plan, state, providers)).toEqual({ kind: 'matches' });
  });
});

// ---------------------------------------------------------------------------------------------
// AC-36, AC-37
// ---------------------------------------------------------------------------------------------

async function recordsOf<K extends StreamKind>(dir: string, kind: K) {
  const { manifest } = await readManifest(dir);
  const out = [];
  for await (const record of readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as never)) out.push(record);
  return out;
}

describe('the input of one revision (AC-36)', () => {
  let bundle: Bundle;
  let plan: ImportPlan;
  beforeAll(async () => {
    bundle = await bundleOf({ p1: [`[h](/p2#手順) [see **/p2**](/p2) [n](/none)\n`, '[f](/f1)\n'], p2: ['## 手順\n'] });
    plan = readyOf(
      (await planOf(bundle, { mapping: { accept: { unresolvedLinks: 'text' }, except: [{ ref: ref('revision', 'p1-0'), action: 'keep' }] } })).result,
    );
  });

  const builderOf = async (attachments: ImportPlan['attachments'] = plan.attachments) => {
    const { manifest } = await readManifest(bundle.dir);
    return createBodyInputBuilder({
      source: manifest.source,
      bundleDigest: plan.bundleDigest,
      pages: plan.pages,
      people: plan.people,
      attachments,
      links: plan.links,
      decisions: plan.decisions,
      sourceAddressText: plan.sourceAddressText,
      targetOrigins: plan.target.origins,
      backlinkOrigins: plan.target.originInputs.backlinkOrigins,
      includeLoopback: plan.target.originInputs.loopbackInternal,
    });
  };

  const inputOf = async (id: string, build: Awaited<ReturnType<typeof builderOf>>) => {
    const revisions = (await recordsOf(bundle.dir, 'revision')) as never as { ref: string }[];
    const links = ((await recordsOf(bundle.dir, 'link')) as LinkRecord[]).filter((link) => link.revision === revisionRef(id));
    const diagnostics = (await recordsOf(bundle.dir, 'diagnostic')) as ImportDiagnostic[];
    const own = new Set(links.flatMap((link) => (link.classification.type === 'unresolved' ? [link.classification.diagnostic] : [])));
    const fragments = contributionOf(plan, id).fragments;
    return build({
      revision: (revisions.find((revision) => revision.ref === revisionRef(id)) as never) ?? null,
      revisionPlan: plan.revisions.find((revision) => revision.ref === revisionRef(id) && revision.selected) as never,
      links,
      diagnostics: diagnostics.filter((diagnostic) => own.has(diagnostic.id)),
      fragments: new Map(fragments.map(({ link, ...rest }) => [link, rest])),
    });
  };

  it('holds only that revision and its links, and reproduces the accepted contribution', async () => {
    const build = await builderOf();
    for (const id of ['p1-0', 'p1-1', 'p2-0']) {
      const input = await inputOf(id, build);
      const refs = new Set<string>([revisionRef(id), ...input.links.map((link) => link.record.ref)]);
      expect(input.decisions.every((decision) => refs.has(decision.ref as string))).toBe(true);
      const result = await preparation.prepareImportedRevision(input);
      if (result.kind !== 'prepared') throw new Error(JSON.stringify(result.issue));
      expect(preparation.matchesPreparedBody(result.revision, contributionOf(plan, id), linksOfRevision(plan, id))).toBe(true);
    }
    expect((await inputOf('p1-0', build)).decisions.map((decision) => decision.action).sort()).toEqual(['inert-link', 'keep']);
    expect((await inputOf('p1-1', build)).diagnostics).toEqual([]);
  });

  it('builds the helper revision and an inert link whose attachment is not indexed', async () => {
    const build = await builderOf([]);
    const helper = plan.revisions.find((revision) => revision.ref === 'helper/revision/root') as never;
    const root = build({ revision: null, revisionPlan: helper, links: [], diagnostics: [], fragments: new Map() });
    expect((await preparation.prepareImportedRevision(root)).kind).toBe('prepared');

    const inert = { ...plan, links: plan.links.map((link) => ({ ...link, disposition: 'inert' as const })) };
    const { manifest } = await readManifest(bundle.dir);
    const links = ((await recordsOf(bundle.dir, 'link')) as LinkRecord[]).filter((link) => link.revision === revisionRef('p1-1'));
    const input = createBodyInputBuilder({
      source: manifest.source,
      bundleDigest: inert.bundleDigest,
      pages: inert.pages,
      people: inert.people,
      attachments: [],
      links: inert.links,
      decisions: [],
      sourceAddressText: 'stop',
      targetOrigins: [],
      backlinkOrigins: [],
      includeLoopback: false,
    })({
      revision: null,
      revisionPlan: plan.revisions.find((revision) => revision.ref === revisionRef('p1-1')) as never,
      links,
      diagnostics: [],
      fragments: new Map(),
    });
    expect(input.links.map((link) => link.target)).toEqual([{ kind: 'inert' }]);
  });
});

describe('what the provider touches (AC-37)', () => {
  let input: Extract<PreparationInput, { mode: 'plan' }>;
  let accepted: ImportPlan;
  beforeAll(async () => {
    const bundle = await bundleOf({ p1: ['[two](/p2#h)\n'], p2: ['## h\n'] });
    const planned = await planOf(bundle);
    accepted = readyOf(planned.result);
    input = planned.calls[0] as Extract<PreparationInput, { mode: 'plan' }>;
  });

  /** A reader on which only `readTargetFacts` answers. */
  const onlyFacts = (state: FakeTarget) =>
    new Proxy(readerOf(state), {
      get: (target, key) =>
        key === 'readTargetFacts'
          ? target.readTargetFacts
          : () => {
              throw new Error(`unexpected ${String(key)}`);
            },
    });

  it('only reads the bundle, and the target facts on re-check', async () => {
    await expect(planImportBodies({ ...input, target: onlyFacts(fakeTarget()) })).resolves.toMatchObject({ kind: 'complete' });
    await expect(
      planImportBodies({
        mode: 'recheck',
        accepted,
        bundle: input.bundle,
        access: accepted.permissions,
        decisions: accepted.decisions,
        target: onlyFacts(fakeTarget()),
      }),
    ).resolves.toMatchObject({ kind: 'complete' });
  });

  it('stops on abort, before and during the call', async () => {
    const before = new AbortController();
    before.abort(new Error('stop'));
    await expect(planImportBodies({ ...input, bundle: { ...input.bundle, signal: before.signal } })).rejects.toThrow('stop');

    const during = new AbortController();
    const target = readerOf(fakeTarget());
    await expect(
      planImportBodies({
        mode: 'recheck',
        accepted,
        bundle: { ...input.bundle, signal: during.signal },
        access: accepted.permissions,
        decisions: accepted.decisions,
        target: {
          ...target,
          readTargetFacts: async (operator) => {
            during.abort(new Error('halt'));
            return target.readTargetFacts(operator);
          },
        },
      }),
    ).rejects.toThrow('cancelled');
  });
});

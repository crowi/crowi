import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, type JsonValue, sha256Hex } from '@crowi/import-contract';
import { ADMINS, pageRecords, personRecord, planAccess, readyPlan, sealAccessBundle, world } from 'src/test/import-access-fixtures';
import { fakeTarget, fixedIds, packAccessValues, readerOf, stubProviders, writeMapping } from 'src/test/import-plan-fixtures';
import { BLOB, baseSpec, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import {
  assertCompletePlan,
  assertMappingSelectorsUsed,
  checkMappingRefs,
  digestImportPlan,
  ImportPlanError,
  readImportPlan,
  readMappingFile,
  writeImportPlan,
} from './plan-file';
import {
  decodeRoleOrder,
  encodeRoleOrder,
  IMPORT_PLAN_LIMITS,
  type ImportMappingFile,
  type ImportPlan,
  type ImportPlanProviders,
  type MappingException,
} from './plan-types';
import { planImportTarget } from './target-plan';

const id = (n: number) => n.toString(16).padStart(24, '0');
const sha = (text: string) => sha256Hex(Buffer.from(text));
const DATE = '2026-01-02T03:04:05.000Z';
const LINK = 'link/l1';

function completePlan(): ImportPlan {
  const policy = { policyId: id(30), headRevision: 'head', epoch: 1, digest: sha('policy') };
  const access = { everyone: 'read', anonymous: 'none', linkClaimant: 'none', principals: [] } as const;
  const role = {
    roleId: id(10),
    stateRevision: 'r1',
    displayName: 'Editors',
    normalizedName: 'editors',
    description: '',
    color: null,
    order: '1.5',
    membership: 'explicit' as const,
    protected: false,
  };
  const actor = { generation: 0, roleIds: [], createdAt: null };
  const revision = (ref: 'revision/r1' | 'revision/r2', n: number, parent: string | null) => ({
    ref,
    pageRef: 'page/p1' as const,
    revisionId: id(n),
    sourceOrdinal: n - 40,
    sequence: n - 40,
    parentRevisionId: parent,
    stageId: id(n + 10),
    revisionKey: `k${n}`,
    historyOperationId: `o${n}`,
    historyEntryId: id(n + 20),
    authorId: id(1),
    createdAt: DATE,
    dateKnown: true,
    sourceBodyDigest: sha(ref),
    sourceBodyBytes: 4,
    bodyConversion: 'none' as const,
    selected: true as const,
  });
  return {
    version: '1.0',
    bundleDigest: sha('bundle'),
    mappingDigest: sha('mapping'),
    sourceIdentityDigest: sha('source'),
    bundleVersion: '1.0',
    contractVersion: '1.0',
    adapter: { name: 'fixture', version: '1' },
    target: {
      identity: sha('target'),
      buildVersion: '2.6.0',
      activation: {
        revisionStaging: true,
        pageMarkerProducers: true,
        modelAuthority: true,
        mode: 'model',
        cutoverVersion: 1,
        evidenceDigest: null,
      },
      root: policy,
      everyoneId: id(31),
      gateEpoch: 2,
      origins: ['https://wiki.example.invalid'],
      originInputs: { operator: [], configured: [], backlinkOrigins: [], loopbackInternal: false },
      upload: { maxBytes: 1000, allowedMime: ['image/png'] },
      storage: { driverName: 'local' },
      search: null,
      ancestors: [],
    },
    migrationIdentity: sha('migration'),
    runId: id(99),
    executionAt: DATE,
    prefix: '/imported',
    rolePrefix: 'imported-',
    sourceAddressText: 'stop',
    people: [
      {
        ref: 'person/alice',
        claimCollisionUserIds: [],
        originalUsernameDigest: sha('alice'),
        step: { kind: 'person.create', userId: id(1), sourceRefDigest: sha('a'), username: 'alice', name: 'Alice', auditOperationId: 'op1' },
        syntheticEmail: 'import@example.invalid',
        reason: 'retained',
      },
      {
        ref: 'person/bob',
        claimCollisionUserIds: [id(2)],
        originalUsernameDigest: null,
        step: { kind: 'person.map', expected: { userId: id(2), username: 'bob', name: 'Bob', emailDigest: sha('b@example.invalid'), status: 2, admin: false } },
        syntheticEmail: null,
        reason: 'mapped',
      },
    ],
    roles: [{ ref: 'role/editors', step: { kind: 'role.map', expected: role }, reason: 'mapped', originalNameDigest: sha('Editors') }],
    memberships: [
      {
        ref: 'roleMembership/m1',
        refs: ['roleMembership/m1'],
        personRefs: ['person/alice'],
        roleRefs: ['role/editors'],
        step: {
          kind: 'membership.add',
          userId: id(1),
          roleId: id(10),
          role,
          mappedRole: true,
          before: actor,
          after: { generation: 1, roleIds: [id(10)], createdAt: DATE },
          relationBefore: null,
          disposition: 'add',
          operationId: 'op2',
          idempotencyKey: 'key2',
          existingPolicyUses: [],
        },
        existingPolicyPaths: [],
      },
    ],
    pages: [
      {
        ref: 'page/p1',
        pageId: id(20),
        parent: null,
        path: '/imported/Guide',
        originalCandidate: { segments: ['Guide'] },
        reason: 'retained',
        pageKind: 'ordinary',
        creatorId: id(1),
        createdAt: DATE,
        updatedAt: DATE,
        lastUpdateUserId: id(1),
        currentRevisionId: id(42),
        creationId: id(21),
        creationKey: 'creation',
        internalPath: '/imported/Guide',
        parentProjectionChanged: false,
      },
    ],
    revisions: [revision('revision/r1', 41, null), revision('revision/r2', 42, id(41))],
    attachments: [
      {
        ref: 'attachment/a1',
        pageRef: 'page/p1',
        pageId: id(20),
        attachmentId: id(50),
        authorId: id(1),
        originalNameDigest: sha('a.png'),
        fileName: 'a.png',
        blobKey: 'attachment/k',
        recordKey: 'record',
        size: 3,
        sha256: sha('abc'),
        createdAt: DATE,
        derivativeKeys: [],
        effectiveMime: 'image/png',
        originalName: 'a.png',
      },
    ],
    decisions: [{ id: 'link:link/l1:inert-link', subject: 'link', ref: LINK, action: 'inert-link', scopeDigest: sha('scope') }],
    links: [
      {
        ref: LINK,
        revision: 'revision/r2',
        location: { start: 0, end: 5, unit: 'utf16' },
        classification: 'unresolved',
        targetRef: null,
        disposition: 'inert',
        diagnosticId: null,
        destinationDigest: sha('destination'),
      },
    ],
    permissions: {
      kind: 'complete',
      value: {
        selectedRevisionRefs: ['revision/r1', 'revision/r2'],
        syntheticRoles: [],
        syntheticMemberships: [],
        resolvedDecisionIds: [],
        historySelections: [{ page: 'page/p1', choice: 'all', approval: 'none', diagnosticIds: [] }],
        ...packAccessValues([
          {
            subject: 'page/p1',
            page: 'page/p1',
            action: 'replace-page-access',
            diagnosticIds: [],
            before: access,
            after: { ...access, principals: [] },
            targetPolicyId: id(30),
          },
        ]),
        explicitPolicies: [],
        details: { provider: 'fixture' },
      },
    },
    preparation: {
      kind: 'complete',
      attachments: [{ ref: 'attachment/a1', effectiveMime: 'image/png', size: 3, sha256: sha('abc'), fileName: 'a.png', originalName: 'a.png' }],
      revisions: ['revision/r1' as const, 'revision/r2' as const].map((ref, n) => ({
        ref,
        bodySha256: sha(`b${n + 1}`),
        bodyBytes: 4,
        metadataWithinBudget: true as const,
        metaSha256: sha(`m${n + 1}`),
        includeLoopback: false,
        backlinkOriginsSha256: sha('origins'),
        fragments: n === 0 ? [{ link: 'link/l1' as const, anchorId: 'heading', targetRevision: 'revision/r2' as const }] : [],
        sourceAddressesKept: n,
      })),
    },
    counts: {
      source: { person: 2, role: 1, roleMembership: 1, page: 1, revision: 2, policy: 1, attachment: 1, link: 1, diagnostic: 0 },
      peopleCreate: 1,
      peopleMap: 1,
      rolesCreate: 0,
      rolesMap: 1,
      membershipAdd: 1,
      membershipAlready: 0,
      pageOrdinary: 1,
      pagePortal: 0,
      helperPages: 0,
      revisionsSelected: 2,
      revisionsExcluded: 0,
      attachments: 1,
      explicitPolicies: 0,
      steps: 9,
      sourceBodyBytes: 12,
      selectedSourceBodyBytes: 8,
      preparedBodyBytes: 8,
      uniqueBundleBlobBytes: 3,
      targetOriginalBlobBytes: 3,
    },
    steps: (
      [
        ['person.create', 'person/alice', id(1)],
        ['person.map', 'person/bob', id(2)],
        ['role.map', 'role/editors', id(10)],
        ['membership.add', 'roleMembership/m1', id(1)],
        ['attachment.store', 'attachment/a1', id(50)],
        ['page.create', 'page/p1', id(20)],
        ['revision.append', 'revision/r2', id(42)],
        ['page.verify', 'page/p1', id(20)],
        ['run.verify', 'helper/run', id(99)],
      ] as const
    ).map(([kind, ref, targetId], index) => ({ index, kind, ref, targetId })),
  };
}

const passThrough = <T>(value: unknown): T => value as T;
const unused = async (): Promise<never> => {
  throw new Error('plan is not used by the codec');
};
const providers: ImportPlanProviders = {
  access: { plan: unused, parse: passThrough, verify: () => {} },
  attachments: { plan: unused, parse: passThrough },
  bodies: { plan: unused, parse: passThrough },
};

const code = (expected: string, reason?: string) => expect.objectContaining({ code: expected, ...(reason !== undefined && { reason }) });
const planError = (reason: string, field?: string) =>
  expect.objectContaining({ code: 'plan-io-invalid', reason, ...(field !== undefined && { context: { field } }) });

let root: string;
let privateDir: string;
let bundleDir: string;

/** A plan the planner made of a sealed bundle, which a write checks against that bundle. */
let sealed: string;
let planned: ImportPlan;
let base: string;

const RICH = {
  synthetic: 'person/alice' as const,
  explicit: ['page/p1' as const],
  choice: (page: string) => (page === 'page/p1' ? ('current-only' as const) : ('all' as const)),
};

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plan-file-base-')));
  sealed = path.join(base, 'bundle');
  const { bundleDigest } = await sealSpec(sealed, baseSpec());
  const mappingFile = await writeMapping(base, bundleDigest);
  const result = await planImportTarget({ bundleDir: sealed, mappingFile, target: readerOf(fakeTarget()) }, stubProviders(RICH), { ids: fixedIds() });
  if (result.kind !== 'ready') throw new Error(result.kind);
  planned = result.plan;
});
afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plan-file-')));
  privateDir = path.join(root, 'private');
  bundleDir = path.join(root, 'bundle');
  await fs.mkdir(privateDir);
  await fs.cp(sealed, bundleDir, { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const planFile = () => path.join(privateDir, 'plan.json');
const write = (plan: ImportPlan = planned, file = planFile(), signal?: AbortSignal) => writeImportPlan(plan, file, bundleDir, providers, signal);

/** Writes raw bytes and returns their digest, to feed the reader something the writer would not produce. */
async function raw(bytes: string | Buffer): Promise<string> {
  await fs.writeFile(planFile(), bytes);
  return createHash('sha256').update(bytes).digest('hex');
}
const serialized = (value: unknown) => `${canonicalJson(value as JsonValue, IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes)}\n`;
const readRaw = async (bytes: string | Buffer) => readImportPlan(planFile(), await raw(bytes), providers);

/** The plan with one change, serialized canonically. */
const changed = (change: (plan: any) => void): string => {
  const plan = structuredClone(completePlan()) as any;
  change(plan);
  return serialized(plan);
};

describe('plan codec', () => {
  it('writes canonical bytes with one LF and returns their digest', async () => {
    const { planDigest } = await write();
    const bytes = await fs.readFile(planFile());
    expect(bytes.toString()).toBe(serialized(planned));
    expect(planDigest).toBe(sha256Hex(bytes));
    expect(digestImportPlan(planned)).toBe(planDigest);
  });

  it('reads back a detached, deeply frozen value', async () => {
    const plan = structuredClone(planned);
    const { planDigest } = await write(plan);
    const read = await readImportPlan(planFile(), planDigest, providers);
    expect(read).toEqual(plan);
    expect(read).not.toBe(plan);
    expect(Object.isFrozen(read)).toBe(true);
    expect(Object.isFrozen(read.pages[0])).toBe(true);
    expect(Object.isFrozen(read.permissions.value.accessChanges[0].after)).toBe(true);
    expect(Object.isFrozen(plan)).toBe(false);
  });

  it('keeps a decision to import the original text of a revision', async () => {
    const mappingFile = await writeMapping(privateDir, planned.bundleDigest, { except: [{ ref: 'revision/p1-1', action: 'original' }] });
    const result = await planImportTarget({ bundleDir, mappingFile, target: readerOf(fakeTarget()) }, stubProviders(RICH), { ids: fixedIds() });
    if (result.kind !== 'ready') throw new Error(result.kind);
    const decision = expect.objectContaining({ subject: 'original-body', ref: 'revision/p1-1', action: 'keep-original' });
    expect(result.plan.decisions).toContainEqual(decision);
    const { planDigest } = await write(result.plan);
    expect((await readImportPlan(planFile(), planDigest, providers)).decisions).toContainEqual(decision);
  });

  it('refuses a digest that was not accepted', async () => {
    await write();
    await expect(readImportPlan(planFile(), sha('other'), providers)).rejects.toEqual(planError('digest'));
  });

  it.each([
    ['pretty printed', `${JSON.stringify(completePlan(), null, 2)}\n`],
    ['without the LF', serialized(completePlan()).slice(0, -1)],
    ['with two LFs', `${serialized(completePlan())}\n`],
    ['with a duplicate key', serialized(completePlan()).replace('{"adapter":', '{"version":"1.0","adapter":')],
    ['not JSON', 'x\n'],
  ])('refuses bytes %s', async (_name, bytes) => {
    await expect(readRaw(bytes)).rejects.toEqual(planError('noncanonical'));
  });

  it.each<[string, (plan: any) => void]>([
    ['an unknown field', (plan) => (plan.approved = true)],
    ['an unknown nested field', (plan) => (plan.pages[0].policySlots = [])],
    ['another version', (plan) => (plan.version = '2.0')],
    ['a pending permissions section', (plan) => (plan.permissions = { kind: 'pending' })],
    ['a pending preparation section', (plan) => (plan.preparation = { kind: 'pending' })],
    ['a candidate revision', (plan) => (plan.revisions[0].selected = null)],
    ['a null creator', (plan) => (plan.pages[0].creatorId = null)],
    ['null counts', (plan) => (plan.counts = null)],
    ['a numeric role order', (plan) => (plan.roles[0].step.expected.order = 2)],
    ['a non-canonical role order', (plan) => (plan.roles[0].step.expected.order = '1.50')],
    ['a map-person decision without the person', (plan) => Object.assign(plan.decisions[0], { subject: 'author', action: 'map-person' })],
    ['an action of another subject', (plan) => (plan.decisions[0].action = 'keep')],
    ['a body contribution with links', (plan) => (plan.preparation.revisions[0].links = [])],
    ['a body contribution without its meta digest', (plan) => delete plan.preparation.revisions[0].metaSha256],
    ['a body contribution without its fragments', (plan) => delete plan.preparation.revisions[0].fragments],
    ['a fragment with an extra field', (plan) => (plan.preparation.revisions[0].fragments[0].url = 'x')],
    [
      'a kept original decided for something else than a revision',
      (plan) => Object.assign(plan.decisions[0], { subject: 'original-body', action: 'keep-original' }),
    ],
    ['an uppercase identifier', (plan) => (plan.runId = 'A'.repeat(24))],
  ])('refuses %s', async (_name, change) => {
    await expect(readRaw(changed(change))).rejects.toEqual(planError('invalid'));
  });

  it.each<[string, string, (plan: any) => void]>([
    ['an extra step', 'steps', (plan) => plan.steps.push({ index: 9, kind: 'page.verify', ref: 'page/p1', targetId: id(20) })],
    ['a missing step', 'steps', (plan) => plan.steps.pop()],
    ['a repeated (kind, ref)', 'steps', (plan) => (plan.steps[5] = { ...plan.steps[7], index: 5 })],
    ['a step index gap', 'steps.index', (plan) => (plan.steps[8].index = 9)],
    ['a step targeting another entry', 'steps', (plan) => (plan.steps[0].targetId = id(2))],
    ['the seed revision appended', 'steps', (plan) => (plan.steps[6] = { index: 6, kind: 'revision.append', ref: 'revision/r1', targetId: id(41) })],
    ['a dangling page reference', 'revisions.pageRef', (plan) => (plan.revisions[1].pageRef = 'page/none')],
    ['a dangling parent', 'pages.parent', (plan) => (plan.pages[0].parent = 'page/none')],
    ['a current revision that is excluded', 'pages.currentRevisionId', (plan) => (plan.pages[0].currentRevisionId = id(40))],
    ['an unplanned author', 'revisions.authorId', (plan) => (plan.revisions[0].authorId = id(7))],
    [
      'a parent that is appended later',
      'revisions.parentRevisionId',
      (plan) => Object.assign(plan.revisions[0], { parentRevisionId: id(42) }) && (plan.revisions[1].parentRevisionId = null),
    ],
    ['a revision without its parent', 'revisions.parentRevisionId', (plan) => (plan.revisions[1].parentRevisionId = null)],
    ['a repeated sequence', 'revisions.sequence', (plan) => (plan.revisions[1].sequence = 1)],
    ['a gap in the sequence', 'revisions.sequence', (plan) => (plan.revisions[1].sequence = 3)],
    ['a sequence against the source order', 'revisions.sequence', (plan) => (plan.revisions[0].sourceOrdinal = 3)],
    ['a current revision that is not the last', 'pages.currentRevisionId', (plan) => (plan.pages[0].currentRevisionId = id(41))],
    ['an attachment on another page id', 'attachments.pageRef', (plan) => (plan.attachments[0].pageId = id(21))],
    ['a duplicate person', 'people', (plan) => plan.people.push(plan.people[1])],
    ['a duplicate path', 'pages.path', (plan) => plan.pages.push({ ...plan.pages[0], ref: 'page/p2', pageId: id(22) })],
    ['a duplicate link', 'links', (plan) => plan.links.push(plan.links[0])],
    ['a membership of an unplanned role', 'memberships.step.roleId', (plan) => (plan.memberships[0].step.roleId = id(11))],
    ['an unknown contribution', 'preparation.revisions', (plan) => (plan.preparation.revisions[0].ref = 'revision/none')],
    ['a missing body contribution', 'preparation.revisions', (plan) => plan.preparation.revisions.pop()],
    ['a missing attachment contribution', 'preparation.attachments', (plan) => plan.preparation.attachments.pop()],
    ['an unselected revision ref', 'permissions.selectedRevisionRefs', (plan) => plan.permissions.value.selectedRevisionRefs.pop()],
    ['a history choice of no page', 'permissions.historySelections', (plan) => (plan.permissions.value.historySelections[0].page = 'page/none')],
    [
      'a current-only choice with every revision selected',
      'permissions.historySelections',
      (plan) => (plan.permissions.value.historySelections[0].choice = 'current-only'),
    ],
    ['an approved exposure without its row', 'permissions.accessChanges', (plan) => (plan.permissions.value.historySelections[0].approval = 'expose-history')],
  ])('refuses %s', async (_name, field, change) => {
    await expect(readRaw(changed(change))).rejects.toEqual(planError('relation', field));
  });

  it('requires every provider parse and accepts only a plan they accept', async () => {
    const plan = planned;
    const { planDigest } = await write(plan);
    for (const missing of ['access', 'attachments', 'bodies'] as const) {
      const partial = { ...providers, [missing]: undefined };
      expect(() => assertCompletePlan(plan, partial)).toThrow(planError('incomplete'));
      await expect(readImportPlan(planFile(), planDigest, partial)).rejects.toEqual(planError('incomplete'));
      await expect(writeImportPlan(plan, path.join(privateDir, 'other'), bundleDir, partial)).rejects.toEqual(planError('incomplete'));
    }
    const refusing: ImportPlanProviders = {
      ...providers,
      bodies: {
        plan: unused,
        parse: () => {
          throw new Error('detail');
        },
      },
    };
    await expect(readImportPlan(planFile(), planDigest, refusing)).rejects.toEqual(planError('invalid', 'providers'));
    expect(await fs.readdir(privateDir)).toEqual(['plan.json']);
  });

  it('refuses a file over the plan limit before reading it', async () => {
    await fs.writeFile(planFile(), '');
    await fs.truncate(planFile(), IMPORT_PLAN_LIMITS.planBytes + 1);
    await expect(readImportPlan(planFile(), sha(''), providers)).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('refuses steps that run out of order, a missing contribution and one for an excluded revision', () => {
    const swapped = structuredClone(planned) as any;
    const creates = swapped.steps.flatMap((step: any, i: number) => (step.kind === 'page.create' ? [i] : []));
    const [first, second] = [creates[0], creates[1]];
    [swapped.steps[first], swapped.steps[second]] = [
      { ...swapped.steps[second], index: first },
      { ...swapped.steps[first], index: second },
    ];
    expect(() => assertCompletePlan(swapped, providers)).toThrow(planError('relation', 'steps.order'));

    const missing = structuredClone(planned) as any;
    missing.preparation.revisions.pop();
    expect(() => assertCompletePlan(missing, providers)).toThrow(planError('relation', 'preparation.revisions'));

    const extra = structuredClone(planned) as any;
    extra.preparation.revisions.push({ ...extra.preparation.revisions[1], ref: 'revision/p1-0' });
    expect(() => assertCompletePlan(extra, providers)).toThrow(planError('relation', 'preparation.revisions'));
  });

  it('allows an excluded revision only where it is not selected and its history exclusion is approved', () => {
    const excluding = (ref: string, approval?: string) => {
      const plan = structuredClone(planned) as any;
      plan.decisions.push({ id: `${ref}:exclude`, subject: 'diagnostic', ref, action: 'exclude-revision', scopeDigest: sha('scope'), historyPage: 'page/p1' });
      if (approval) plan.permissions.value.historySelections.find((selection: any) => selection.page === 'page/p1').approval = approval;
      return () => assertCompletePlan(plan, providers);
    };
    expect(excluding('revision/p1-0')).not.toThrow();
    expect(excluding('revision/p1-1')).toThrow(planError('relation', 'decisions'));
    expect(excluding('revision/p1-0', 'none')).toThrow(planError('relation', 'permissions.historySelections'));
  });

  it('refuses to write a plan of another bundle', async () => {
    const other = path.join(root, 'other-bundle');
    await sealSpec(other, { ...baseSpec(), blobs: [BLOB, 'unused'] });
    await expect(writeImportPlan(planned, planFile(), other, providers)).rejects.toEqual(planError('bundle'));
  });

  it('keeps role order as the number it came from', () => {
    for (const order of [0, -0, 1.5, -3, 1e300, 2 ** 60, 5e-324]) expect(Object.is(decodeRoleOrder(encodeRoleOrder(order)), order)).toBe(true);
    for (const text of ['01', '1.0', 'Infinity', 'NaN', '', ' 1']) expect(() => decodeRoleOrder(text)).toThrow(TypeError);
    expect(() => encodeRoleOrder(Number.NaN)).toThrow(TypeError);
  });
});

describe('access values (AC-20)', () => {
  const value = (plan: any) => plan.permissions.value;
  it.each<[string, string, (plan: any) => void]>([
    ['values out of order', 'permissions.accessAfters', (plan) => value(plan).accessAfters.reverse()],
    ['a repeated value', 'permissions.accessBefores', (plan) => value(plan).accessBefores.push(value(plan).accessBefores[0])],
    [
      'a value no row uses',
      'permissions.accessBefores',
      (plan) => {
        const extra = { everyone: 'edit', anonymous: 'none', linkClaimant: 'none', principals: [] };
        value(plan).accessBefores.push({ digest: sha(JSON.stringify(extra)), value: extra });
        value(plan).accessBefores.sort((a: any, b: any) => (a.digest < b.digest ? -1 : 1));
      },
    ],
    ['a digest without a value', 'permissions.accessAfters', (plan) => (value(plan).accessAfters = [])],
    ['a changed value', 'permissions.accessAfters', (plan) => (value(plan).accessAfters[0].value.everyone = 'edit')],
    ['a changed digest', 'permissions.accessAfters', (plan) => (value(plan).accessAfters[0].digest = sha('other'))],
  ])('refuses %s', async (_name, field, edit) => {
    const plan = () => {
      const copy = structuredClone(completePlan()) as any;
      const rows = value(copy).accessChanges;
      const second = packAccessValues([
        {
          subject: 'page/p1',
          page: 'page/p1',
          action: 'expose-history',
          diagnosticIds: [],
          before: null,
          after: { everyone: 'edit', anonymous: 'none', linkClaimant: 'none', principals: [] },
          targetPolicyId: id(30),
        },
      ]);
      // A second distinct value, so that the order of a list can be changed.
      value(copy).accessAfters = [...value(copy).accessAfters, ...second.accessAfters].sort((a: any, b: any) => (a.digest < b.digest ? -1 : 1));
      value(copy).accessChanges = [...rows, ...second.accessChanges];
      value(copy).historySelections[0].approval = 'none';
      edit(copy);
      return copy;
    };
    expect(() => assertCompletePlan(plan(), providers)).toThrow(planError('relation', field));
  });

  it('takes a row whose before is null with no value for it', () => {
    const plan = structuredClone(completePlan()) as any;
    value(plan).accessChanges[0].before = null;
    value(plan).accessBefores = [];
    expect(() => assertCompletePlan(plan, providers)).not.toThrow();
  });
});

describe('access against the sealed bundle (AC-10)', () => {
  let accessDir: string;
  beforeAll(async () => {
    accessDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-file-access-'));
  });
  afterAll(async () => {
    await fs.rm(accessDir, { recursive: true, force: true });
  });

  it('refuses to write a changed scope digest or diagnostic', async () => {
    const dir = path.join(accessDir, 'bundle');
    const bundleDigest = await sealAccessBundle(dir, {
      records: [personRecord('alice'), ...pageRecords([{ id: 'a', historyAccess: 'unknown', past: [{ access: { everyone: 'none' } }] }])],
    });
    const run = await planAccess({
      dir,
      bundleDigest,
      mappingDir: accessDir,
      world: world(),
      access: { steward: ADMINS, differentHistory: 'like-page' },
    });
    const plan = readyPlan(run);
    await expect(writeImportPlan(plan, path.join(accessDir, 'as-made.json'), dir, run.providers)).resolves.toBeDefined();
    for (const edit of [
      (value: any) => (value.details.decisions[0].scopeDigest = sha('other')),
      (value: any) => (value.details.diagnostics[0].id = 'history-access:zz'),
    ]) {
      const copy = structuredClone(plan) as any;
      edit(copy.permissions.value);
      await expect(writeImportPlan(copy, path.join(accessDir, 'changed.json'), dir, run.providers)).rejects.toEqual(
        expect.objectContaining({ code: 'plan-io-invalid' }),
      );
    }
  });
});

describe('private plan file', () => {
  const entries = () => fs.readdir(privateDir);
  const fileHandlePrototype = async () => {
    const handle = await fs.open(path.join(root, 'probe'), 'w');
    await handle.close();
    return Object.getPrototypeOf(handle) as fs.FileHandle;
  };

  it('publishes a 0600 file whatever the umask, leaving no temporary', async () => {
    const previous = process.umask(0o277);
    try {
      await write();
    } finally {
      process.umask(previous);
    }
    expect((await fs.stat(planFile())).mode & 0o777).toBe(0o600);
    expect(await entries()).toEqual(['plan.json']);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a file', () => fs.writeFile(planFile(), 'mine')],
    ['a directory', () => fs.mkdir(planFile())],
    ['a symlink', () => fs.symlink(path.join(root, 'elsewhere'), planFile())],
  ])('does not replace %s already at the name', async (_name, create) => {
    await create();
    const before = await fs.lstat(planFile());
    await expect(write()).rejects.toEqual(planError('exists'));
    expect((await fs.lstat(planFile())).ino).toBe(before.ino);
    expect(await entries()).toEqual(['plan.json']);
  });

  it('refuses a destination inside the bundle, also through a symlink', async () => {
    await fs.mkdir(path.join(bundleDir, 'sub'));
    await fs.symlink(bundleDir, path.join(privateDir, 'alias'));
    for (const file of [path.join(bundleDir, 'plan.json'), path.join(bundleDir, 'sub', 'plan.json'), path.join(privateDir, 'alias', 'plan.json')]) {
      await expect(write(planned, file)).rejects.toEqual(planError('inside-bundle'));
    }
    expect((await fs.readdir(bundleDir, { recursive: true })).map(String)).not.toContain('plan.json');
    await fs.rmdir(path.join(bundleDir, 'sub'));
    await expect(write(planned, path.join(root, 'bundle-next.json'))).resolves.toBeDefined();
  });

  it('completes a short write', async () => {
    const proto = await fileHandlePrototype();
    const original = proto.write;
    const spy = jest.spyOn(proto, 'write').mockImplementation(function (this: fs.FileHandle, ...args: any[]) {
      return (original as any).call(this, args[0], args[1], Math.min(args[2], 100), args[3]);
    } as never);
    await write();
    expect(spy.mock.calls.length).toBeGreaterThan(10);
    expect((await fs.readFile(planFile())).toString()).toBe(serialized(planned));
  });

  it.each(['write', 'sync', 'rename'] as const)('removes its own files when %s fails', async (stage) => {
    const failure = async () => {
      throw new Error(`secret ${root}`);
    };
    if (stage === 'rename') jest.spyOn(fs, 'rename').mockImplementation(failure);
    else jest.spyOn(await fileHandlePrototype(), stage).mockImplementation(failure as never);
    const error = await write().catch((e) => e);
    expect(error).toEqual(planError('write-failure'));
    expect(error.message).not.toContain(root);
    expect(error.cause).toBeUndefined();
    expect(await entries()).toEqual([]);
  });

  it('keeps the published file when the directory cannot be synced, and reports its digest', async () => {
    const proto = await fileHandlePrototype();
    const original = proto.sync;
    let calls = 0;
    jest.spyOn(proto, 'sync').mockImplementation(async function (this: fs.FileHandle) {
      calls += 1;
      if (calls === 2) throw new Error('directory');
      return original.call(this);
    });
    const error = await write().catch((e) => e);
    expect(error).toEqual(planError('sync-unconfirmed'));
    expect(error.context.planDigest).toBe(digestImportPlan(planned));
    expect(await entries()).toEqual(['plan.json']);
  });

  it('leaves nothing when aborted, before or during the write', async () => {
    const reason = new Error('stop');
    await expect(write(planned, planFile(), AbortSignal.abort(reason))).rejects.toBe(reason);
    const controller = new AbortController();
    jest.spyOn(await fileHandlePrototype(), 'sync').mockImplementation(async () => controller.abort(reason));
    await expect(write(planned, planFile(), controller.signal)).rejects.toBe(reason);
    expect(await entries()).toEqual([]);
  });

  it('refuses a leftover empty reservation and a path that is not a regular file', async () => {
    await fs.writeFile(planFile(), '');
    await expect(readImportPlan(planFile(), sha(''), providers)).rejects.toEqual(planError('noncanonical'));
    await expect(write()).rejects.toEqual(planError('exists'));
    await expect(readImportPlan(privateDir, sha(''), providers)).rejects.toEqual(planError('not-regular-file'));
    await expect(readImportPlan(path.join(root, 'absent'), sha(''), providers)).rejects.toEqual(planError('read-failure'));
  });
});

describe('mapping file', () => {
  const base = { version: '1.0', bundleDigest: sha('bundle'), prefix: '/imported', rolePrefix: 'imported-', rootPage: null };
  const mappingPath = () => path.join(privateDir, 'mapping.json');
  const readText = async (text: string | Buffer) => {
    await fs.writeFile(mappingPath(), text);
    return readMappingFile(mappingPath());
  };
  const read = (mapping: Record<string, unknown>) => readText(JSON.stringify({ ...base, ...mapping }));

  it('reads formatted JSON, fills omitted arrays and digests the raw value', async () => {
    const source = { ...base, access: { b: 1, a: 'x' } };
    const { mapping, mappingDigest } = await readText(`${JSON.stringify(source, null, 4)}\n`.replace('"/imported"', '"\\/imported"'));
    expect(mapping).toEqual({ ...source, targetOrigins: [], twins: [], people: [], roles: [], except: [] });
    expect(Object.isFrozen(mapping)).toBe(true);
    // Key order, spacing and equivalent escapes do not change the digest; an explicit default does.
    expect(mappingDigest).toBe(sha256Hex(canonicalJson(source as JsonValue, 10_000)));
    expect((await read({ access: source.access, except: [] })).mappingDigest).not.toBe(mappingDigest);
  });

  it('accepts the same key in different objects and one selector with different actions', async () => {
    const { mapping } = await read({
      people: [
        { person: 'person/a', userId: id(1) },
        { person: 'person/b', userId: id(1) },
      ],
      except: [
        { diagnostic: 'd1', action: 'root' },
        { diagnostic: 'd1', action: 'missing-person' },
        { ref: 'revision/r1', action: 'keep' },
      ],
    });
    expect(mapping.except).toHaveLength(3);
  });

  it.each([
    ['a nested duplicate key', `{"version":"1.0","accept":{"emptyBodies":"note","emptyBodies":"note"}}`],
    ['a duplicate key written with an escape', `{"people":[{"person":"person/a","\\u0070erson":"person/b"}]}`],
    ['a BOM', `\ufeff${JSON.stringify(base)}`],
    ['a fraction', `{"access":1.5}`],
    ['broken JSON', '{'],
  ])('refuses %s', async (_name, text) => {
    await expect(readText(text)).rejects.toEqual(code('mapping-invalid', 'json'));
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unknown field', { extra: 1 }],
    ['an unknown accept key', { accept: { everything: 'accept' } }],
    ['a wrong accept value', { accept: { emptyBodies: 'drop' } }],
    ['another version', { version: '2.0' }],
    ['a missing rootPage', { rootPage: undefined }],
    ['a wrong ref kind', { rootPage: 'person/a' }],
    ['a bad target id', { people: [{ person: 'person/a', userId: 'x' }] }],
    [
      'a person mapped twice',
      {
        people: [
          { person: 'person/a', userId: id(1) },
          { person: 'person/a', userId: id(2) },
        ],
      },
    ],
    [
      'a role mapped twice',
      {
        roles: [
          { role: 'role/a', roleId: id(1) },
          { role: 'role/a', roleId: id(1) },
        ],
      },
    ],
    ['a page in two twins', { twins: [{ ordinary: 'page/a', portal: 'page/a' }] }],
    [
      'an exception twice',
      {
        except: [
          { ref: 'link/l', action: 'text' },
          { ref: 'link/l', action: 'text' },
        ],
      },
    ],
    ['both selectors on one exception', { except: [{ ref: 'link/l', diagnostic: 'd', action: 'text' }] }],
    ['an unknown exception action', { except: [{ diagnostic: 'd', action: 'merge' }] }],
    ['a root exception beside preserve-path', { accept: { missingParents: 'preserve-path' }, except: [{ diagnostic: 'd', action: 'root' }] }],
  ])('refuses %s', async (_name, mapping) => {
    await expect(read(mapping)).rejects.toEqual(code('mapping-invalid', 'schema'));
  });

  it('refuses a file over 32 MiB, and what is not a regular file', async () => {
    await fs.writeFile(mappingPath(), '');
    await fs.truncate(mappingPath(), IMPORT_PLAN_LIMITS.mappingBytes + 1);
    await expect(readMappingFile(mappingPath())).rejects.toEqual(code('import.bound.exceeded'));
    await expect(readMappingFile(privateDir)).rejects.toEqual(code('mapping-invalid', 'not-regular-file'));
  });

  const refs = new Map([
    ['page/p', 'page'],
    ['page/q', 'page'],
    ['person/a', 'person'],
    ['role/r', 'role'],
    ['revision/r', 'revision'],
  ] as const);
  const mappingOf = (fields: Partial<ImportMappingFile>): ImportMappingFile => ({ ...(base as ImportMappingFile), targetOrigins: [], ...fields });

  it('checks that every reference exists with its kind', () => {
    const full = mappingOf({
      rootPage: 'page/p',
      twins: [{ ordinary: 'page/p', portal: 'page/q' }],
      people: [{ person: 'person/a', userId: id(1) }],
      roles: [{ role: 'role/r', roleId: id(2) }],
      helperAuthor: 'person/a',
      accept: { missingAuthors: 'missing-person' },
      except: [
        { ref: 'revision/r', action: 'person/a' },
        { ref: 'helper/revision/root', action: 'note' },
        { diagnostic: 'd', action: 'accept' },
        { ref: 'revision/r', action: 'original' },
      ],
    });
    expect(() => checkMappingRefs(full, refs)).not.toThrow();
  });

  it.each<[string, Partial<ImportMappingFile>]>([
    ['rootPage', { rootPage: 'page/none' }],
    ['twins.0.portal', { twins: [{ ordinary: 'page/p', portal: 'page/none' }] }],
    ['people.0.person', { people: [{ person: 'person/none', userId: id(1) }] }],
    ['roles.0.role', { roles: [{ role: 'role/none', roleId: id(1) }] }],
    ['helperAuthor', { helperAuthor: 'person/none' }],
    ['accept.missingAuthors', { accept: { missingAuthors: 'person/none' } }],
    ['except.0.ref', { except: [{ ref: 'revision/none', action: 'keep' }] }],
    ['except.0.action', { except: [{ ref: 'revision/r', action: 'person/none' }] }],
    ['except.0.ref', { except: [{ ref: 'page/p', action: 'original' }] }],
    ['except.0.ref', { except: [{ ref: 'helper/revision/root', action: 'original' }] }],
    ['except.0.ref', { except: [{ diagnostic: 'd', action: 'original' }] }],
  ])('names %s when its reference is missing', (field, mapping) => {
    expect(() => checkMappingRefs(mappingOf(mapping), refs)).toThrow(expect.objectContaining({ code: 'mapping-ref-invalid', context: { field } }));
  });

  it('refuses a selector or helper author that decided nothing', () => {
    const used: MappingException = { diagnostic: 'd', action: 'accept' };
    const mapping = mappingOf({ except: [used, { diagnostic: 'd', action: 'stop' }], helperAuthor: 'missing-person' });
    const all = new Set(mapping.except);
    expect(() => assertMappingSelectorsUsed(mapping, { exceptions: all, helperCreated: true })).not.toThrow();
    expect(() => assertMappingSelectorsUsed(mapping, { exceptions: new Set([used]), helperCreated: true })).toThrow(
      expect.objectContaining({ code: 'decision-invalid', context: { field: 'except.1' } }),
    );
    expect(() => assertMappingSelectorsUsed(mapping, { exceptions: all, helperCreated: false })).toThrow(
      expect.objectContaining({ code: 'decision-invalid', context: { field: 'helperAuthor' } }),
    );
    // An accept key that applied to nothing is allowed.
    expect(() => assertMappingSelectorsUsed(mappingOf({ accept: { emptyBodies: 'note' } }), { exceptions: new Set(), helperCreated: false })).not.toThrow();
  });

  it('keeps a canonical plan file strict where a mapping file is lenient', async () => {
    await expect(readRaw(`${JSON.stringify(completePlan())}\n`)).rejects.toBeInstanceOf(ImportPlanError);
  });
});

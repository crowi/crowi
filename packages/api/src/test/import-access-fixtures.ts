/**
 * The fake authorization reader, the sealed bundles with access records and the planner run of the page access tests.
 * A test describes a target and a source in words and runs the real access provider with stub attachment and body
 * providers, so that every value a test asserts is written by hand.
 */
import type { ImportExpectedAccess, ImportPermissionBinding, ImportRecord } from '@crowi/import-contract';
import type { ExistingAccessPage, ImportAccessTargetReader } from 'src/repository/import-access-target-repository';
import type { AccessActorFact, AccessPolicyFact, AccessRoleFact } from 'src/service/import/access-types';
import { createImportAccessProvider } from 'src/service/import/plan-access';
import type { AccessLimits } from 'src/service/import/plan-access-input';
import type { AccessDetails } from 'src/service/import/plan-access-types';
import { digestImportPlan } from 'src/service/import/plan-file';
import type { AccessInput, AccessRecheckInput, ImportMappingFile, ImportPlan, ImportPlanProviders, PlanResult } from 'src/service/import/plan-types';
import { planImportTarget, recheckImportPlan } from 'src/service/import/target-plan';
import { type FakeTarget, fakeTarget, fixedIds, hex, readerOf, stubAttachments, stubBodies, writeMapping } from 'src/test/import-plan-fixtures';
import { historyAccessNote, pageOf, ref, revisionOf, withoutFsync } from '../../../import-contract/src/__fixtures__/build-bundles';
import { note, policy } from '../../../import-contract/src/__fixtures__/sources/shared';
import { BundleWriter } from '../../../import-contract/src/bundle-writer';
import { chunks, source as defaultSource, input, sha } from '../../../import-contract/src/test-fixtures';

export { pageOf, ref, revisionOf };

export type Level = 'none' | 'read' | 'comment' | 'edit' | 'manage';

export const EVERYONE = hex(0xeee);
/** The steward Role of the tests: an existing Role no source knows. */
export const ADMINS = hex(0xa0);
export const ADMIN_USER = hex(0xad);

export type ExpectedInput = Readonly<{
  everyone: Level | null;
  anonymous?: Level | null;
  linkClaimant?: Level | null;
  /** `person/<id>` or `role/<id>` to level. */
  principals?: Readonly<Record<string, Level>>;
}>;

export const expected = ({ everyone, anonymous = 'none', linkClaimant = 'none', principals = {} }: ExpectedInput): ImportExpectedAccess => ({
  everyone,
  anonymous,
  linkClaimant,
  principals: Object.entries(principals).map(([name, level]) => {
    const [kind, id] = name.split('/');
    return { principal: kind as 'person' | 'role', ref: ref(kind as 'person' | 'role', id), level };
  }),
});

export const personRecord = (id: string, displayName = id): ImportRecord => ({
  kind: 'person',
  ref: ref('person', id),
  displayName,
  email: `${id}@example.invalid`,
  username: id,
  missingAttributes: [],
});

export const roleRecord = (id: string, name = id): ImportRecord => ({
  kind: 'role',
  ref: ref('role', id),
  name,
  sourceName: name,
  ownership: 'source-static',
  synthetic: false,
});

export const membershipRecord = (role: string, person: string): ImportRecord => ({
  kind: 'roleMembership',
  ref: ref('roleMembership', `${role}-${person}`),
  role: ref('role', role),
  person: ref('person', person),
});

export type PolicyInput = Readonly<{
  coverage?: 'complete' | 'partial' | 'absent';
  access: ExpectedInput | null;
  bindings?: readonly ImportPermissionBinding[];
}>;

export const policyRecord = (subject: `page/${string}` | `attachment/${string}`, { coverage = 'complete', access, bindings = [] }: PolicyInput): ImportRecord =>
  policy(subject, {
    coverage,
    mode: 'explicit',
    bindings: [...bindings],
    evidence: ['recorded'],
    losses: coverage === 'complete' ? [] : [`permission:${subject}`],
    expectedAccess: access === null ? null : expected(access),
  }) as ImportRecord;

export type PageInput = Readonly<{
  id: string;
  parent?: string;
  /** Twins are an ordinary and a portal page of one path. */
  kind?: 'ordinary' | 'portal';
  pathCandidate?: readonly string[];
  /** `null` records a page without an author, whose current revision has none either. */
  author?: null;
  /** `null` records past revisions without an author. */
  pastAuthor?: null;
  policy?: PolicyInput;
  historyAccess?: 'same-as-page' | 'narrower' | 'unknown';
  /** Past revisions, each with its own recorded access or none. */
  past?: readonly (PolicyInput | null)[];
  attachments?: readonly Readonly<{ id: string; policy?: PolicyInput; accessCoverage?: 'complete' | 'partial' | 'absent' }>[];
}>;

const BLOB = 'bytes';

/** The records of pages with a current revision each; a page without a policy takes everyone: read. */
export function pageRecords(pages: readonly PageInput[]): ImportRecord[] {
  const records: ImportRecord[] = [];
  for (const page of pages) {
    const { id, parent, kind = 'ordinary', pathCandidate = [id], author, pastAuthor } = page;
    const { policy: access, historyAccess = 'same-as-page', past = [], attachments = [] } = page;
    const current = past.length;
    records.push({
      ...pageOf(id, parent ?? null, historyAccess, current),
      pageKind: kind,
      pathCandidate: [...pathCandidate],
      creator: author === null ? null : ref('person', 'alice'),
    });
    past.forEach((value, ordinal) => {
      const revision = revisionOf(id, ordinal, false, `old ${ordinal}`, pastAuthor === null ? null : 'alice');
      records.push({
        ...revision,
        historicalAccess:
          value === null
            ? null
            : { coverage: value.coverage ?? 'complete', expectedAccess: value.access === null ? null : expected(value.access), evidence: ['recorded'] },
      });
    });
    records.push(revisionOf(id, current, true, id, author === null ? null : 'alice'));
    // Only a page read like its current version needs no history diagnostic.
    if (historyAccess !== 'same-as-page') records.push(historyAccessNote(id));
    records.push(policyRecord(ref('page', id), access ?? { access: { everyone: 'read' } }));
    for (const attachment of attachments) {
      records.push({
        kind: 'attachment',
        ref: ref('attachment', attachment.id),
        page: ref('page', id),
        author: ref('person', 'alice'),
        filename: `${attachment.id}.bin`,
        declaredMime: null,
        size: Buffer.byteLength(BLOB),
        sha256: sha(BLOB),
        accessCoverage: attachment.accessCoverage ?? attachment.policy?.coverage ?? 'complete',
        accessEvidence: ['recorded'],
      });
      if (attachment.policy) records.push(policyRecord(ref('attachment', attachment.id), attachment.policy));
    }
  }
  return [...records, ...records.flatMap(missingAuthorNotes)];
}

/** A record without its creator or author has to be declared by a loss diagnostic of its own. */
function missingAuthorNotes(record: ImportRecord): ImportRecord[] {
  const missing = (record.kind === 'page' && record.creator === null) || (record.kind === 'revision' && record.author === null);
  if (!missing) return [];
  const sourceRef = record.ref;
  return [note(`author:${sourceRef}`, { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef })];
}

export type SealOptions = Readonly<{
  records: readonly ImportRecord[];
  /** A Confluence export that recorded permissions, whose partial records may be adopted. */
  eligible?: boolean;
  /** What differs from an export whose partial records may be adopted. */
  source?: Readonly<{ kind?: string; adapterName?: string; adapterVersion?: string; selection?: Readonly<Record<string, string>> }>;
  history?: 'available' | 'unavailable';
  zeroWork?: boolean;
  /** Another dataset makes another source identity. */
  dataset?: string;
}>;

/** Seals the records with a validator that accepts anything. */
export async function sealAccessBundle(
  dir: string,
  { records: given, eligible = false, source = {}, history = 'available', zeroWork = false, dataset }: SealOptions,
): Promise<string> {
  // Every policy that is not complete has to be declared by a loss diagnostic of its subject.
  const losses = given.flatMap((record) => (record.kind === 'policy' && record.coverage !== 'complete' ? [record.subject] : []));
  const records: readonly ImportRecord[] = [
    ...given,
    ...losses.map((subject) =>
      note(`permission:${subject}`, { subject: 'permission', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: subject }),
    ),
  ];
  const declared = (prefix: string) => (losses.some((subject) => subject.startsWith(prefix)) ? ('partial' as const) : ('complete' as const));
  const overrides = eligible
    ? {
        source: {
          kind: source.kind ?? 'confluence',
          instance: 'inst',
          dataset: 'ds',
          adapter: { name: source.adapterName ?? '@crowi/plugin-import-confluence', version: source.adapterVersion ?? '1' },
          contractVersion: '1.0' as const,
        },
        selection: source.selection ?? { permissions: 'record' },
      }
    : {};
  const manifest = input({ checkpointSupport: 'none', ...overrides });
  if (dataset !== undefined) Object.assign(manifest, { source: { ...(overrides.source ?? defaultSource), dataset } });
  const sealed = await withoutFsync(async () => {
    const writer = await BundleWriter.open(dir, manifest);
    if (records.some((record) => record.kind === 'attachment')) await writer.blob(chunks(BLOB));
    for (const record of records) await writer.record(record);
    return writer.seal(
      {
        finishedAt: '2026-01-01T01:00:00.000Z',
        capabilities: {
          pages: { permissions: declared('page/'), history },
          attachments: { permissions: declared('attachment/') },
          consistency: { snapshot: 'point-in-time', basis: ['database snapshot'] },
          checkpoint: 'none',
        },
        gaps: [],
        decisions: [],
        zeroWork,
      },
      async () => undefined,
    );
  });
  return sealed.bundleDigest;
}

// ---------------------------------------------------------------------------------------------
// The target
// ---------------------------------------------------------------------------------------------

export type AccessTarget = {
  actors: AccessActorFact[];
  roles: AccessRoleFact[];
  witnesses: Map<string, string[]>;
  policies: Map<string, AccessPolicyFact>;
  scopes: Map<string, ExistingAccessPage[]>;
};

export const roleFact = (roleId: string, name: string, membership: AccessRoleFact['membership'] = 'explicit'): AccessRoleFact => ({
  roleId,
  name,
  stateRevision: null,
  membership,
  protected: membership === 'implicit-all',
});

export const actorFact = (
  userId: string,
  name: string,
  roleIds: readonly string[] = [],
  status = 2,
  claimPageIds: readonly string[] = [],
): AccessActorFact => ({
  userId,
  name,
  status,
  generation: roleIds.length > 0 ? 1 : 0,
  roleIds: [...roleIds],
  claimPageIds: [...claimPageIds],
});

export function fakeAccessTarget(state: AccessTarget): ImportAccessTargetReader {
  return {
    async *readAccessActors() {
      yield* structuredClone(state.actors);
    },
    async *readAccessRoles() {
      yield* structuredClone(state.roles);
    },
    async *scanRoleWitnessStateUserIds(roleId) {
      yield* state.witnesses.get(roleId) ?? [];
    },
    async readAccessPolicy(policyId) {
      return structuredClone(state.policies.get(policyId) as AccessPolicyFact);
    },
    async *scanAccessScopePages(policyId) {
      yield* structuredClone(state.scopes.get(policyId) ?? []);
    },
  };
}

export type UserInput = Readonly<{
  id: string;
  name: string;
  roles?: readonly string[];
  status?: number;
  /** A source person mapped onto this account. */
  person?: string;
}>;

export type WorldInput = Readonly<{
  users?: readonly UserInput[];
  /** Existing target Roles besides everyone and the steward Role. */
  roles?: readonly Readonly<{ id: string; name: string; source?: string }>[];
}>;

export type World = Readonly<{
  target: FakeTarget;
  access: AccessTarget;
  mapping: Readonly<{ people: { person: `person/${string}`; userId: string }[]; roles: { role: `role/${string}`; roleId: string }[] }>;
}>;

/** An installation with the steward Role held by one active administrator, plus what the test adds. */
export function world({ users = [], roles = [] }: WorldInput = {}): World {
  const target = fakeTarget();
  const all = [{ id: ADMIN_USER, name: 'admin', roles: [ADMINS] }, ...users];
  const access: AccessTarget = {
    actors: all.map((user) => actorFact(user.id, user.name, user.roles ?? [], user.status ?? 2)).sort((a, b) => (a.userId < b.userId ? -1 : 1)),
    roles: [roleFact(EVERYONE, 'Everyone', 'implicit-all'), roleFact(ADMINS, 'Migration Managers'), ...roles.map((role) => roleFact(role.id, role.name))].sort(
      (a, b) => (a.roleId < b.roleId ? -1 : 1),
    ),
    witnesses: new Map([[ADMINS, [ADMIN_USER]]]),
    policies: new Map(),
    scopes: new Map(),
  };
  const mapping = { people: [] as World['mapping']['people'], roles: [] as World['mapping']['roles'] };
  for (const user of users) {
    if (!user.person) continue;
    mapping.people.push({ person: ref('person', user.person), userId: user.id });
    target.people.push({
      userId: user.id,
      username: user.person,
      name: user.name,
      email: `${user.person}@existing.invalid`,
      status: user.status ?? 2,
      admin: false,
    });
    target.actors.set(user.id, { generation: (user.roles?.length ?? 0) > 0 ? 1 : 0, roleIds: [...(user.roles ?? [])], createdAt: null });
    for (const roleId of user.roles ?? [])
      target.relations.set(`${user.id}:${roleId}`, { present: true, actorGeneration: 1, createdAt: '2026-01-01T00:00:00.000Z' });
  }
  for (const role of roles) {
    if (!role.source) continue;
    mapping.roles.push({ role: ref('role', role.source), roleId: role.id });
    target.roles.push({
      roleId: role.id,
      stateRevision: null,
      displayName: role.name,
      normalizedName: role.name.toLowerCase(),
      description: '',
      color: null,
      order: 1,
      membership: 'explicit',
      protected: false,
    });
  }
  return { target, access, mapping };
}

// ---------------------------------------------------------------------------------------------
// The planner
// ---------------------------------------------------------------------------------------------

export type AccessRun = Readonly<{
  result: PlanResult;
  /** The inputs the access provider was given, and what it answered. */
  calls: { input: AccessInput | AccessRecheckInput; answer: Awaited<ReturnType<NonNullable<ImportPlanProviders['access']>['plan']>> }[];
  providers: ImportPlanProviders;
  bundleDir: string;
}>;

export type AccessRunOptions = Readonly<{
  dir: string;
  bundleDigest: string;
  world: World;
  access: unknown;
  limits?: AccessLimits;
  signal?: AbortSignal;
  /** The directory the mapping file is written to. */
  mappingDir: string;
  accept?: Record<string, string>;
  mapping?: Partial<ImportMappingFile>;
  attachments?: NonNullable<ImportPlanProviders['attachments']>;
}>;

export function accessProviders(world_: World, limits?: AccessLimits, attachments?: ImportPlanProviders['attachments']) {
  const access = createImportAccessProvider({ reader: fakeAccessTarget(world_.access), ...(limits && { limits }) });
  const calls: AccessRun['calls'] = [];
  const spied: NonNullable<ImportPlanProviders['access']> = {
    ...access,
    async plan(given) {
      const answer = await access.plan(given);
      calls.push({ input: given, answer });
      return answer;
    },
  };
  return { providers: { access: spied, attachments: attachments ?? stubAttachments(), bodies: stubBodies() } satisfies ImportPlanProviders, calls };
}

export async function planAccess(options: AccessRunOptions): Promise<AccessRun> {
  const { dir, bundleDigest, world: world_, access, limits, signal, mappingDir, accept, mapping, attachments } = options;
  const { providers, calls } = accessProviders(world_, limits, attachments);
  const mappingFile = await writeMapping(mappingDir, bundleDigest, {
    people: world_.mapping.people,
    roles: world_.mapping.roles,
    access: access as never,
    ...(accept && { accept }),
    ...mapping,
  });
  const result = await planImportTarget({ bundleDir: dir, mappingFile, target: readerOf(world_.target), ...(signal && { signal }) }, providers, {
    ids: fixedIds(),
  });
  return { result, calls, providers, bundleDir: dir };
}

export const readyPlan = (run: Pick<AccessRun, 'result'>): ImportPlan => {
  if (run.result.kind !== 'ready') {
    throw new Error(`${run.result.kind}: ${JSON.stringify('report' in run.result ? run.result.report.issues.slice(0, 8) : run.result)}`);
  }
  return run.result.plan;
};

export const recheck = (run: AccessRun, plan: ImportPlan, world_: World) =>
  recheckImportPlan({
    bundleDir: run.bundleDir,
    plan,
    expectedDigest: digestImportPlan(plan),
    target: readerOf(world_.target),
    providers: accessProviders(world_, undefined, run.providers.attachments).providers,
  });

export const finalDetails = (plan: ImportPlan): Extract<AccessDetails, { stage: 'final' }> => {
  const details = plan.permissions.value.details as unknown as AccessDetails;
  if (details.stage !== 'final') throw new Error('not a final plan');
  return details;
};

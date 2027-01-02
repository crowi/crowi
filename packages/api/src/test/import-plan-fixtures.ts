/**
 * The fake target and the stub providers of the import planner tests: a reader whose facts a test changes, and providers
 * that answer correctly unless a test edits their answer. The body provider runs the real revision conversion.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type BundleRef,
  canonicalJson,
  type ImportDiagnostic,
  type ImportExpectedAccess,
  type JsonValue,
  type LinkRecord,
  readManifest,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
} from '@crowi/import-contract';
import type { AllocatedIdentity, AncestorFact, ImportPlanTargetReader, RegionOccupant } from 'src/repository/import-plan-target-repository';
import { type BodyLinkInput, type PlannedBodyTarget, parseBodyContributions, prepareImportedRevision } from 'src/service/import/body-preparation';
import type { ImportRoleUse, PersonIdentity, RoleIdentity, RoleRelation } from 'src/service/import/people-roles';
import { createImportIdSource, importIssue } from 'src/service/import/plan-allocation';
import {
  type AccessAfter,
  type AccessChange,
  type AccessContribution,
  type AccessValue,
  type AccessInput,
  type AccessRecheckInput,
  type AttachmentPreparation,
  type BodyContribution,
  type Contribution,
  IMPORT_PLAN_LIMITS,
  type ImportMappingFile,
  type ImportPlan,
  type ImportPlanProviders,
  type ImportTargetDraft,
  type LinkPlan,
  type PlanIssue,
  type PlanRef,
  type PreparationInput,
  type SelectedRevisionPlan,
  type TargetFacts,
} from 'src/service/import/plan-types';
import { z } from 'zod';

export const ORIGIN = 'https://wiki.example.invalid';
export const EXECUTION_AT = '2026-03-01T00:00:00.000Z';
export const hex = (n: number) => n.toString(16).padStart(24, '0');
export const digestOf = (text: string) => sha256Hex(Buffer.from(text, 'utf8'));
export const bytes = (value: unknown) => canonicalJson(value as JsonValue, IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes);

export const fixedIds = () => {
  let counter = 0;
  return createImportIdSource({
    clock: () => new Date(EXECUTION_AT),
    random: (size) => Buffer.from((++counter).toString(16).padStart(size * 2, '0'), 'hex'),
    uuid: () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`,
  });
};

// ---------------------------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------------------------

export type FakeTarget = {
  facts: TargetFacts;
  region: RegionOccupant[];
  ancestors: AncestorFact[];
  people: PersonIdentity[];
  ineligibleIds: string[];
  usernameConflicts: { value: string; userIds: string[] }[];
  emailConflicts: { value: string; userIds: string[] }[];
  roles: RoleIdentity[];
  invalidRoleIds: string[];
  occupiedNames: string[];
  activeCount: number;
  actors: Map<string, { generation: number; roleIds: string[]; createdAt: string | null }>;
  relations: Map<string, RoleRelation>;
  uses: Map<string, (ImportRoleUse & { path: string })[]>;
  takenIds: Set<string>;
};

export function fakeTarget(): FakeTarget {
  return {
    facts: {
      identity: digestOf('installation'),
      buildVersion: '2.6.0',
      activation: {
        revisionStaging: true,
        pageMarkerProducers: true,
        modelAuthority: true,
        mode: 'model',
        cutoverVersion: 1,
        evidenceDigest: null,
      },
      root: { policyId: hex(0xaaa), headRevision: 'head-1', epoch: 1, digest: digestOf('root') },
      everyoneId: hex(0xeee),
      gateEpoch: 1,
      origins: [ORIGIN],
      originInputs: { operator: [ORIGIN], configured: [], backlinkOrigins: [ORIGIN], loopbackInternal: true },
      upload: { maxBytes: 1_000_000, allowedMime: ['application/octet-stream', 'image/png'] },
      storage: { driverName: 'local' },
      search: null,
      ancestors: [],
    },
    region: [],
    ancestors: [],
    people: [],
    ineligibleIds: [],
    usernameConflicts: [],
    emailConflicts: [],
    roles: [],
    invalidRoleIds: [],
    occupiedNames: [],
    activeCount: 0,
    actors: new Map(),
    relations: new Map(),
    uses: new Map(),
    takenIds: new Set(),
  };
}

/** A reader over `state`, which a test may change between planning and re-checking. */
export function readerOf(state: FakeTarget): ImportPlanTargetReader {
  return {
    readTargetFacts: async (operator) => ({
      ...structuredClone(state.facts),
      originInputs: { ...state.facts.originInputs, operator: [...operator] },
    }),
    async *scanRegion() {
      yield* state.region;
    },
    readAncestors: async () => [...state.ancestors],
    isCreatablePath: (candidate) => candidate.startsWith('/') && !candidate.includes('//') && !candidate.includes('/_'),
    decodePath: (candidate) => candidate,
    readPeople: async (ids, usernames, emails) => ({
      people: state.people.filter((person) => ids.includes(person.userId)),
      ineligibleIds: state.ineligibleIds.filter((id) => ids.includes(id)),
      usernameConflicts: state.usernameConflicts.filter((conflict) => usernames.includes(conflict.value)),
      emailConflicts: state.emailConflicts.filter((conflict) => emails.includes(conflict.value)),
    }),
    readRoles: async (ids, names) => ({
      roles: state.roles.filter((role) => ids.includes(role.roleId)),
      invalidRoleIds: state.invalidRoleIds.filter((id) => ids.includes(id)),
      occupiedNormalizedNames: state.occupiedNames.filter((name) => names.includes(name)),
      activeCount: state.activeCount,
    }),
    normalizeRoleCandidate: (displayName) => ({ normalizedName: displayName.toLowerCase(), reserved: false, validPresentation: true }),
    readActorRoles: async (userId, roleIds) => ({
      actor: state.actors.get(userId) ?? { generation: 0, roleIds: [], createdAt: null },
      relations: roleIds.map((roleId) => ({ roleId, value: state.relations.get(`${userId}:${roleId}`) ?? null })),
    }),
    async *readMappedRoleUses(roleId) {
      yield* state.uses.get(roleId) ?? [];
    },
    checkAllocatedIds: async (ids: readonly AllocatedIdentity[]) => ids.filter((identity) => state.takenIds.has(identity.id)),
  };
}

// ---------------------------------------------------------------------------------------------
// Bundle reading for the providers
// ---------------------------------------------------------------------------------------------

async function recordsOf<K extends StreamKind>(dir: string, kind: K) {
  const { manifest } = await readManifest(dir);
  const out = [];
  for await (const record of readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as never)) out.push(record);
  return out as Extract<import('@crowi/import-contract').ImportRecord, { kind: K }>[];
}

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

/** A row with its values written out, as the tests edit it; `packAccessValues` names them by digest. */
export type RichAccessChange = Omit<AccessChange, 'before' | 'after'> & { before: ImportExpectedAccess | null; after: AccessAfter };
export type RichAccessContribution = Omit<AccessContribution, 'accessChanges' | 'accessBefores' | 'accessAfters'> & { accessChanges: RichAccessChange[] };

export function packAccessValues(rows: readonly RichAccessChange[]) {
  const befores = new Map<string, ImportExpectedAccess>();
  const afters = new Map<string, AccessAfter>();
  const nameOf = <T>(map: Map<string, T>, value: T): string => {
    const digest = sha256Hex(bytes(value));
    map.set(digest, value);
    return digest;
  };
  const accessChanges = rows.map(
    ({ before, after, ...row }): AccessChange => ({ ...row, before: before === null ? null : nameOf(befores, before), after: nameOf(afters, after) }),
  );
  const listed = <T>(map: Map<string, T>): AccessValue<T>[] => [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([digest, value]) => ({ digest, value }));
  return { accessChanges, accessBefores: listed(befores), accessAfters: listed(afters) };
}

export type AccessOptions = Readonly<{
  choice?: (page: BundleRef<'page'>) => 'all' | 'current-only';
  /** A synthetic Role the access check asks for, with one person added to it. */
  synthetic?: BundleRef<'person'>;
  /** Pages that get an explicit policy. */
  explicit?: readonly PlanRef[];
  edit?: (value: RichAccessContribution, call: number) => RichAccessContribution;
  /** Changes the packed contribution, after `edit`. */
  raw?: (value: AccessContribution) => AccessContribution;
}>;

export const SYNTHETIC_ROLE = 'helper/role/attachment-readers' as const;

const stubDetails = z.strictObject({ provider: z.literal('fixture'), note: z.string().optional(), items: z.unknown().optional() });

async function accessValue(input: AccessInput, options: AccessOptions): Promise<RichAccessContribution> {
  const { draft, bundle, requiredDecisions } = input;
  // A provider answers the same input in the same order: the plan keeps its lists as returned.
  const pages = (await recordsOf(bundle.dir, 'page')).sort((a, b) => (a.ref < b.ref ? -1 : 1));
  const revisions = (await recordsOf(bundle.dir, 'revision')).sort((a, b) => (a.ref < b.ref ? -1 : 1));
  const historyDiagnostics = (page: string) => requiredDecisions.filter((d) => d.subject === 'history-access' && d.sourceRef === page).map((d) => d.id);
  const policies = await recordsOf(bundle.dir, 'policy');
  const expected = (subject: string) => policies.find((policy) => policy.subject === subject)?.expectedAccess ?? null;

  const historySelections: AccessContribution['historySelections'][number][] = [];
  const accessChanges: RichAccessChange[] = [];
  for (const page of pages) {
    const diagnosticIds = historyDiagnostics(page.ref);
    const past = revisions.some((revision) => revision.page === page.ref && !revision.current);
    const choice = options.choice?.(page.ref) ?? 'all';
    const approval =
      choice === 'current-only'
        ? past || diagnosticIds.length > 0
          ? 'exclude-history'
          : 'none'
        : page.historyAccess === 'same-as-page' && diagnosticIds.length === 0
          ? 'none'
          : 'expose-history';
    historySelections.push({ page: page.ref, choice, approval, diagnosticIds });
    if (approval === 'expose-history') {
      accessChanges.push({
        subject: page.ref,
        page: page.ref,
        action: 'expose-history',
        diagnosticIds,
        before: expected(page.ref),
        after: { everyone: 'read', anonymous: 'none', linkClaimant: 'none', principals: [] },
        targetPolicyId: draft.target.root.policyId,
      });
    }
  }
  const selected = revisions.flatMap((revision) => (revision.current || (options.choice?.(revision.page) ?? 'all') === 'all' ? [revision.ref as PlanRef] : []));
  if (draft.pages.some((page) => page.ref === 'helper/root')) selected.push('helper/revision/root');

  return {
    selectedRevisionRefs: selected,
    syntheticRoles: options.synthetic ? [{ ref: SYNTHETIC_ROLE, name: 'attachment readers' }] : [],
    syntheticMemberships: options.synthetic ? [{ person: options.synthetic, role: SYNTHETIC_ROLE }] : [],
    resolvedDecisionIds: requiredDecisions.filter((d) => d.subject === 'permission' || d.subject === 'history-access').map((d) => d.id),
    historySelections,
    accessChanges,
    explicitPolicies: (options.explicit ?? []).map((ref) => ({
      ...(draft.pages.find((page) => page.ref === ref) as ImportTargetDraft['pages'][number]).policySlots[0],
      bindingCount: 2,
    })),
    details: { provider: 'fixture' },
  };
}

export function stubAccess(options: AccessOptions = {}) {
  const calls: (AccessInput | AccessRecheckInput)[] = [];
  let planned = 0;
  const provider: NonNullable<ImportPlanProviders['access']> = {
    async plan(input): Promise<Contribution<AccessContribution>> {
      calls.push(input);
      if (input.mode === 'recheck') return { kind: 'complete', value: structuredClone(input.access) };
      const rich = await accessValue(input, options);
      const edited = options.edit ? options.edit(rich, ++planned) : rich;
      const value: AccessContribution = { ...edited, ...packAccessValues(edited.accessChanges) };
      return { kind: 'complete', value: options.raw ? options.raw(value) : value };
    },
    parse(value) {
      const contribution = value as AccessContribution;
      stubDetails.parse(contribution.details);
      return contribution;
    },
    verify() {},
  };
  return Object.assign(provider, { calls });
}

// ---------------------------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------------------------

export function stubAttachments(edit: (value: AttachmentPreparation) => AttachmentPreparation = (value) => value) {
  const calls: PreparationInput[] = [];
  const provider: NonNullable<ImportPlanProviders['attachments']> = {
    async plan(input): Promise<Contribution<AttachmentPreparation>> {
      calls.push(input);
      const records = await recordsOf(input.bundle.dir, 'attachment');
      const attachments = records
        .map((record) => ({
          ref: record.ref,
          effectiveMime: record.declaredMime ?? 'application/octet-stream',
          size: record.size,
          sha256: record.sha256,
          fileName: record.filename,
          originalName: record.filename,
        }))
        .sort((a, b) => (a.ref < b.ref ? -1 : 1));
      return { kind: 'complete', value: edit({ attachments, refused: [] }) };
    },
    parse: (value) =>
      z
        .array(
          z.strictObject({
            ref: z.string(),
            effectiveMime: z.string(),
            size: z.number().int().nonnegative(),
            sha256: z.string(),
            fileName: z.string(),
            originalName: z.string(),
          }),
        )
        .parse(value) as never,
  };
  return Object.assign(provider, { calls });
}

// ---------------------------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------------------------

export type BodiesResult = { revisions: readonly BodyContribution[]; links: readonly LinkPlan[] };

type BodySource = Pick<
  ImportPlan | ImportTargetDraft,
  'pages' | 'revisions' | 'people' | 'attachments' | 'links' | 'target' | 'sourceAddressText' | 'bundleDigest'
>;

async function convert(dir: string, plan: BodySource, decisions: PreparationInput['decisions']) {
  const revisionRecords = new Map((await recordsOf(dir, 'revision')).map((record) => [record.ref as string, record]));
  const links = new Map((await recordsOf(dir, 'link')).map((record) => [record.ref as string, record]));
  const diagnostics = (await recordsOf(dir, 'diagnostic')) as ImportDiagnostic[];
  const { manifest } = await readManifest(dir);
  const pages = new Map(plan.pages.map((page) => [page.ref, page]));
  const usernames = new Map(plan.people.map((entry) => [entry.ref, entry.step.kind === 'person.create' ? entry.step.username : entry.step.expected.username]));
  const attachmentIds = new Map(plan.attachments.map((attachment) => [attachment.ref, attachment.attachmentId]));

  const targetOf = (record: LinkRecord, linkPlan: LinkPlan): PlannedBodyTarget => {
    if (linkPlan.disposition === 'inert') return { kind: 'inert' };
    if (record.classification.type === 'external') return { kind: 'external', url: record.classification.url };
    const ref = (record.classification as { ref: string }).ref;
    if (ref.startsWith('page/')) {
      return { kind: 'page', ref: ref as BundleRef<'page'>, path: (pages.get(ref as PlanRef) as { path: string }).path, fragment: null };
    }
    if (ref.startsWith('person/')) return { kind: 'person', ref: ref as BundleRef<'person'>, username: usernames.get(ref as PlanRef) as string };
    return { kind: 'attachment', ref: ref as BundleRef<'attachment'>, attachmentId: attachmentIds.get(ref as BundleRef<'attachment'>) as string };
  };

  const revisions: BodyContribution[] = [];
  const out: LinkPlan[] = [];
  const issues: PlanIssue[] = [];
  for (const revision of plan.revisions) {
    if (revision.selected !== true) continue;
    const record = revisionRecords.get(revision.ref) ?? null;
    const own: BodyLinkInput[] = plan.links
      .filter((link) => link.revision === revision.ref && link.disposition !== 'excluded-revision')
      .map((link) => {
        const source = links.get(link.ref) as LinkRecord;
        return { record: source, plan: link, target: targetOf(source, link) };
      });
    const result = await prepareImportedRevision({
      source: manifest.source,
      bundleDigest: plan.bundleDigest,
      revision: record,
      revisionPlan: revision as SelectedRevisionPlan,
      pagePath: (pages.get(revision.pageRef) as { path: string }).path,
      links: own,
      diagnostics,
      decisions,
      targetOrigins: plan.target.origins,
      backlinkOrigins: plan.target.originInputs.backlinkOrigins,
      includeLoopback: plan.target.originInputs.loopbackInternal,
      // The per-revision choice of the plan wins over its default.
      sourceAddressText:
        (decisions.find((decision) => decision.subject === 'source-address' && decision.ref === revision.ref)?.action as 'keep' | 'stop' | undefined) ??
        plan.sourceAddressText,
    });
    if (result.kind === 'prepared') {
      revisions.push(result.revision.contribution);
      out.push(...result.revision.links);
      continue;
    }
    const { code, link, offset: _offset, revision: ref, ...rest } = result.issue;
    const direct = code === 'link-decision-missing' || code === 'source-address-visible' || code === 'empty-body-decision';
    const fragment = link !== undefined && !!(links.get(link) as LinkRecord).destination.fragment;
    const decisionKind =
      code === 'source-address-visible' ? 'sourceAddresses' : code === 'link-decision-missing' ? (fragment ? 'lostFragments' : 'unresolvedLinks') : undefined;
    const refs: PlanRef[] = decisionKind && decisionKind !== 'sourceAddresses' && link ? [link, ref] : link ? [ref, link] : [ref];
    issues.push(
      importIssue(direct ? code : 'preparation-rejected', {
        refs,
        ...(!direct && { reason: code }),
        ...(decisionKind && { decisionKind }),
        ...rest,
      }),
    );
  }
  return { revisions: revisions.sort((a, b) => (a.ref < b.ref ? -1 : 1)), links: out, issues };
}

export function stubBodies(edit: (value: BodiesResult) => BodiesResult = (value) => value) {
  const calls: PreparationInput[] = [];
  const provider: NonNullable<ImportPlanProviders['bodies']> = {
    async plan(input): Promise<Contribution<BodiesResult>> {
      calls.push(input);
      const plan = input.mode === 'plan' ? input.draft : input.accepted;
      const { revisions, links, issues } = await convert(input.bundle.dir, plan, input.decisions);
      if (issues.length > 0) return { kind: 'issues', issues, complete: true };
      const order = new Map(plan.links.map((link, i) => [link.ref, i]));
      links.sort((a, b) => (order.get(a.ref) as number) - (order.get(b.ref) as number));
      return { kind: 'complete', value: edit({ revisions, links }) };
    },
    parse: (value) => parseBodyContributions(value),
  };
  return Object.assign(provider, { calls });
}

export const stubProviders = (options: AccessOptions = {}) => ({ access: stubAccess(options), attachments: stubAttachments(), bodies: stubBodies() });

// ---------------------------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------------------------

let mappingFiles = 0;

export async function writeMapping(dir: string, bundleDigest: string, fields: Partial<ImportMappingFile> = {}): Promise<string> {
  const file = path.join(dir, `mapping-${++mappingFiles}.json`);
  const mapping = {
    version: '1.0',
    bundleDigest,
    prefix: '/imported',
    rolePrefix: 'imported',
    targetOrigins: [ORIGIN],
    rootPage: null,
    helperAuthor: 'person/alice',
    ...fields,
  };
  await writeFile(file, JSON.stringify(mapping));
  return file;
}

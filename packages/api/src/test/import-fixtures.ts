/**
 * Stands in for the run that the data import's runner will be: it holds the accepted plan, the claim and the
 * completed-step count, and mints the authority the production composition alone may mint.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UPLOAD_ALLOWED_MIME } from '@crowi/api-contract';
import { blobPath } from '@crowi/import-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { sha256Hex } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { readAllActiveRoles, readEveryoneRole } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import type { ImportAttachmentRepository } from 'src/repository/import-attachment-repository';
import type { ImportOrderedHistoryRepository } from 'src/repository/import-ordered-history-repository';
import type { ImportPageCreationRepository } from 'src/repository/import-page-creation-repository';
import type { ImportPeopleRolesRepository } from 'src/repository/import-people-roles-repository';
import { createImportAttachmentRepository } from 'src/repository/mongoose/import-attachment-repository';
import { createImportOrderedHistoryRepository } from 'src/repository/mongoose/import-ordered-history-repository';
import { createImportPageCreationRepository } from 'src/repository/mongoose/import-page-creation-repository';
import { createImportPeopleRolesRepository } from 'src/repository/mongoose/import-people-roles-repository';
import { executeAttachmentStep, type PlannedAttachment } from 'src/service/import/attachments';
import { type CoreImportSessionInput, type ImportAuthority, openImportAuthority, type PlannedStep } from 'src/service/import/authority';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import { executeRevisionAppendStep, type PlannedRevisionAppend, plannedVersionOf } from 'src/service/import/ordered-history';
import {
  executePageCreationStep,
  type ImportPageAccessCoverage,
  type ImportPageExpectedProgress,
  type PlannedPageCreation,
} from 'src/service/import/page-publication';
import {
  type ActorRoles,
  executeMembershipStep,
  executePersonStep,
  executeRoleStep,
  type ImportStepMode,
  type ImportStepResult,
  type PlannedMembership,
  type PlannedPerson,
  type PlannedRole,
  plannedRoleIdentity,
  type RoleIdentity,
} from 'src/service/import/people-roles';
import type { AttachmentPlan, LinkPlan, PagePlan, PlanRef, SelectedRevisionPlan } from 'src/service/import/plan-types';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import { type UnvalidatedBinding, validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import { UPLOAD_MAX_BYTES_DEFAULT } from 'src/util/upload-limit';
import { parentScopeOf } from './import-creation-fixtures';

export const hexId = (): string => new Types.ObjectId().toHexString();
export const EXECUTION_AT = '2026-12-01T03:04:05.006Z';
const DIGEST = 'a'.repeat(64);

let sequence = 0;
export const uniqueName = (prefix: string): string => `${prefix}${Date.now().toString(36)}${(sequence++).toString(36)}`;

export type PersonCreatePlan = Extract<PlannedPerson, { kind: 'person.create' }>;
export type RoleCreatePlan = Extract<PlannedRole, { kind: 'role.create' }>;

export const IMPORTED_PAGE_BODY = 'imported secret walrus';

export type PageStepOptions = {
  path: string;
  creatorId: Types.ObjectId;
  authorId?: Types.ObjectId;
  /** Own bindings give the Page its own policy; without them it inherits the scope its path resolves to. */
  own?: readonly UnvalidatedBinding[];
  managerlessConfirmed?: boolean;
  dateKnown?: boolean;
  body?: string;
  /** The inherited scope, when the parent is not yet published at the time the step is planned. */
  parentScope?: PlannedPageCreation['parentScope'];
};

export type RevisionStepOptions = {
  authorId?: Types.ObjectId;
  revisionId?: string;
  body?: string;
  createdAt?: string;
  dateKnown?: boolean;
};

export type CoverageOverride = Partial<ImportPageAccessCoverage['principals'][number]> & { userId: string };

export type TestAttachmentSetup = Partial<Pick<CoreImportSessionInput, 'bundle' | 'upload' | 'tmpDir'>> & {
  wrap?: (repository: ImportAttachmentRepository) => ImportAttachmentRepository;
};

/** A planned attachment of a new page, with the keys derived from its ids. */
export function testAttachmentEntry(bytes: Buffer, overrides: Partial<AttachmentPlan> = {}): AttachmentPlan {
  const pageId = overrides.pageId ?? hexId();
  const attachmentId = overrides.attachmentId ?? hexId();
  return {
    pageId,
    attachmentId,
    authorId: hexId(),
    fileName: 'file.jpg',
    originalName: 'file.jpg',
    blobKey: `attachment/${pageId}/${attachmentId}`,
    derivativeKeys: ['jpg', 'png', 'webp'].map((ext) => `attachment/${pageId}/derivatives/${attachmentId}/display-v1.${ext}`),
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    createdAt: '2020-02-03T04:05:06.007Z',
    effectiveMime: 'image/jpeg',
    ...overrides,
  } as AttachmentPlan;
}

export function writeTestBlob(bundleDir: string, bytes: Buffer): void {
  const file = path.join(bundleDir, blobPath(createHash('sha256').update(bytes).digest('hex')));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

export function testBundle(dir: string, entries: readonly { sha256: string; size: number }[], signal?: AbortSignal): CoreImportSessionInput['bundle'] {
  const manifest = { blobs: entries.map(({ sha256, size }) => ({ sha256, size })) } as unknown as CoreImportSessionInput['bundle']['manifest'];
  return { dir, manifest, bundleDigest: DIGEST, signal };
}

export class TestImportRun {
  readonly runId = hexId();
  readonly planDigest = 'b'.repeat(64);
  readonly plan: PlannedStep[] = [];
  readonly repository: ImportPeopleRolesRepository;
  completedSteps = 0;
  verifyOnly = false;
  readonly prepared = new Map<PlanRef, PreparedImportedRevision>();
  readonly links = new Map<PlanRef, readonly LinkPlan[]>();
  readonly progress = new Map<string, ImportPageExpectedProgress>();
  readonly coverage = new Map<string, ImportPageAccessCoverage>();
  /** Suspended accounts the projection names, and per-account overrides of what it expects. */
  readonly futureActive: string[] = [];
  readonly overrides = new Map<string, CoverageOverride>();
  targetCheck: (step: PlannedPageCreation, completedSteps: number) => Promise<void> = async () => undefined;
  wrapPages: (repository: ImportPageCreationRepository) => ImportPageCreationRepository = (repository) => repository;

  claimLost = false;
  wrapHistory: (repository: ImportOrderedHistoryRepository) => ImportOrderedHistoryRepository = (repository) => repository;
  plannedPolicies = new Set<string>();

  constructor(
    private readonly crowi: Crowi,
    wrap: (repository: ImportPeopleRolesRepository) => ImportPeopleRolesRepository = (repository) => repository,
    private readonly attachments: TestAttachmentSetup = {},
  ) {
    this.repository = wrap(createImportPeopleRolesRepository(crowi));
  }

  /** A fresh authority, as each invocation of the runner would open. */
  open(repository: ImportPeopleRolesRepository = this.repository): ImportAuthority {
    const { wrap = (inner: ImportAttachmentRepository) => inner, bundle, upload, tmpDir } = this.attachments;
    return openImportAuthority({
      storeIdentity: repository.storeIdentity,
      repository,
      planDigest: this.planDigest,
      runId: this.runId,
      executionAt: EXECUTION_AT,
      readAcceptedStep: async (index) => this.plan[index] ?? null,
      assertClaim: async () => {
        if (this.claimLost) throw new Error('claim-lost');
        return { completedSteps: this.completedSteps, verifyOnly: this.verifyOnly };
      },
      expectedActorAt: async (index, userId) => this.actorAt(index, userId),
      expectedPerson: async (userId) =>
        (this.plan.find(
          (step) => (step.kind === 'person.create' && step.userId === userId) || (step.kind === 'person.map' && step.expected.userId === userId),
        ) as PlannedPerson | undefined) ?? null,
      expectedRole: async (roleId) =>
        (this.plan.find((step) => (step.kind === 'role.create' && step.roleId === roleId) || (step.kind === 'role.map' && step.expected.roleId === roleId)) as
          | PlannedRole
          | undefined) ?? null,
      isPlannedNewPolicy: (policyId) => this.plannedPolicies.has(policyId),
      attachmentRepository: wrap(createImportAttachmentRepository(this.crowi, repository.storeIdentity)),
      bundle: bundle ?? testBundle('', []),
      upload: upload ?? { maxBytes: UPLOAD_MAX_BYTES_DEFAULT, allowedMime: UPLOAD_ALLOWED_MIME },
      tmpDir: tmpDir ?? os.tmpdir(),
      pageCreationRepository: this.wrapPages(createImportPageCreationRepository(this.crowi, repository.storeIdentity)),
      orderedHistoryRepository: this.wrapHistory(createImportOrderedHistoryRepository(this.crowi, repository.storeIdentity)),
      readAcceptedLinks: async (ref) => this.links.get(ref) ?? [],
      readPreparedRevision: async (ref) => this.prepared.get(ref) ?? null,
      readPageExpectedProgress: async (pageId, completedSteps) => this.progress.get(pageId) ?? this.progressOf(pageId, completedSteps),
      readPageAccessCoverage: async (pageId) => this.coverage.get(pageId) ?? this.coverageOf(pageId),
      assertCreationTarget: (step, completedSteps) => this.targetCheck(step, completedSteps),
    });
  }

  /** A planned Page creation with its prepared seed; its coverage is computed from the accounts as they are when read. */
  async page(options: PageStepOptions): Promise<PlannedPageCreation> {
    const index = this.plan.length;
    const pageRef = `page:${index}:${hexId()}` as PlanRef;
    const seedRef = `revision:${index}:${hexId()}` as PlanRef;
    const pageId = hexId();
    const authorId = (options.authorId ?? options.creatorId).toHexString();
    const body = options.body ?? IMPORTED_PAGE_BODY;
    const meta = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [], rawSpaceLinks: [], relativeLinks: [] };
    const dateKnown = options.dateKnown ?? true;
    const createdAt = '2019-03-04T05:06:07.008Z';
    const parentScope = options.parentScope ?? (await parentScopeOf(options.path));
    let policy: PlannedPageCreation['policy'] = { kind: 'inherit', scope: parentScope };
    if (options.own) {
      const validated = await validatePageAccessBindings(this.crowi, options.own);
      if (validated.kind !== 'ok') throw new Error('bindings rejected');
      const canonical = canonicalizeBindings(validated.bindings);
      policy = {
        kind: 'own',
        allocation: {
          pageRef,
          policyId: hexId(),
          headRevision: hexId(),
          manifestId: hexId(),
          operationId: hexId(),
          idempotencyKey: `import-genesis-${hexId()}`,
        },
        bindings: canonical.sorted,
        digest: canonical.digest,
        managerlessConfirmed: options.managerlessConfirmed ?? false,
      };
    }
    const page: PagePlan = {
      ref: pageRef,
      pageId,
      parent: null,
      path: options.path,
      originalCandidate: { segments: [] },
      reason: 'retained',
      pageKind: options.path.endsWith('/') ? 'portal' : 'ordinary',
      creatorId: options.creatorId.toHexString(),
      createdAt,
      updatedAt: createdAt,
      lastUpdateUserId: authorId,
      currentRevisionId: hexId(),
      creationId: hexId(),
      creationKey: `page:${pageId}`,
      internalPath: `/_crowi-internal/creation/${pageId}`,
      parentProjectionChanged: false,
    };
    const seed: SelectedRevisionPlan = {
      ref: seedRef,
      pageRef,
      revisionId: hexId(),
      sourceOrdinal: 1,
      sequence: 1,
      parentRevisionId: null,
      stageId: hexId(),
      revisionKey: `revision:${pageId}`,
      historyOperationId: randomUUID(),
      historyEntryId: hexId(),
      authorId,
      createdAt: '2019-03-05T06:07:08.009Z',
      dateKnown,
      sourceBodyDigest: sha256Hex(body) as SelectedRevisionPlan['sourceBodyDigest'],
      sourceBodyBytes: Buffer.byteLength(body),
      bodyConversion: 'none',
      selected: true,
    };
    const contribution = {
      ref: seedRef,
      bodySha256: sha256Hex(body) as SelectedRevisionPlan['sourceBodyDigest'],
      bodyBytes: Buffer.byteLength(body),
      metadataWithinBudget: true as const,
      metaSha256: sha256Hex(JSON.stringify(meta)) as SelectedRevisionPlan['sourceBodyDigest'],
      includeLoopback: false,
      backlinkOriginsSha256: sha256Hex('') as SelectedRevisionPlan['sourceBodyDigest'],
      fragments: [],
      sourceAddressesKept: 0,
    };
    this.prepared.set(seedRef, {
      ref: seedRef,
      revisionId: seed.revisionId,
      pageRef,
      path: options.path,
      authorId,
      createdAt: seed.createdAt,
      dateKnown,
      parentRevisionId: null,
      sequence: 1,
      body,
      format: 'markdown',
      contentType: 'markdown',
      type: 'snapshot',
      meta,
      viewableHeadingAnchors: [],
      sourceBodyDigest: seed.sourceBodyDigest,
      bodyConversion: 'none',
      links: [],
      contribution,
    });
    const step: PlannedPageCreation = { index, runId: this.runId, kind: 'page.create', page, seed, body: contribution, parentScope, policy };
    this.plan.push(step);
    return step;
  }

  /** The latest version the run has counted done, and the one its current step appends to the same Page. */
  private progressOf(pageId: string, completedSteps: number): ImportPageExpectedProgress {
    const declaration = this.plan.find((s): s is PlannedPageCreation => s.kind === 'page.create' && s.page.pageId === pageId);
    if (!declaration) throw new Error('unknown page');
    const done = this.plan.slice(0, Math.max(completedSteps, 0)).flatMap((step) => plannedVersionOf(step, pageId) ?? []);
    const next = this.plan[completedSteps];
    return { latestCompleted: done.at(-1) ?? declaration.seed, nextInFlight: next?.kind === 'revision.append' ? plannedVersionOf(next, pageId) : null };
  }

  /** The next selected version of a planned Page, appended after its last planned one. */
  revision(declaration: PlannedPageCreation, options: RevisionStepOptions = {}): PlannedRevisionAppend {
    const { pageId, creationId, ref: pageRef, path } = declaration.page;
    const earlier = this.plan.flatMap((step) => (step.kind === 'revision.append' && step.pageId === pageId ? [step.revision] : []));
    const parent = earlier.at(-1) ?? declaration.seed;
    const index = this.plan.length;
    const ref = `revision:${index}:${hexId()}` as PlanRef;
    const body = options.body ?? `${IMPORTED_PAGE_BODY} ${index}`;
    const meta = { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [], rawSpaceLinks: [], relativeLinks: [] };
    const revision: SelectedRevisionPlan = {
      ref,
      pageRef,
      revisionId: options.revisionId ?? hexId(),
      sourceOrdinal: parent.sourceOrdinal + 1,
      sequence: parent.sequence + 1,
      parentRevisionId: parent.revisionId,
      stageId: hexId(),
      revisionKey: `revision:${ref}`,
      historyOperationId: randomUUID(),
      historyEntryId: hexId(),
      authorId: options.authorId?.toHexString() ?? declaration.seed.authorId,
      createdAt: options.createdAt ?? `2019-05-06T07:08:09.${String(index % 1000).padStart(3, '0')}Z`,
      dateKnown: options.dateKnown ?? true,
      sourceBodyDigest: sha256Hex(body) as SelectedRevisionPlan['sourceBodyDigest'],
      sourceBodyBytes: Buffer.byteLength(body),
      bodyConversion: 'none',
      selected: true,
    };
    const contribution = {
      ref,
      bodySha256: sha256Hex(body) as SelectedRevisionPlan['sourceBodyDigest'],
      bodyBytes: Buffer.byteLength(body),
      metadataWithinBudget: true as const,
      metaSha256: sha256Hex(JSON.stringify(meta)) as SelectedRevisionPlan['sourceBodyDigest'],
      includeLoopback: false,
      backlinkOriginsSha256: sha256Hex('') as SelectedRevisionPlan['sourceBodyDigest'],
      fragments: [],
      sourceAddressesKept: 0,
    };
    this.prepared.set(ref, {
      ref,
      revisionId: revision.revisionId,
      pageRef,
      path,
      authorId: revision.authorId,
      createdAt: revision.createdAt,
      dateKnown: revision.dateKnown,
      parentRevisionId: revision.parentRevisionId,
      sequence: revision.sequence,
      body,
      format: 'markdown',
      contentType: 'markdown',
      type: 'snapshot',
      meta,
      viewableHeadingAnchors: [],
      sourceBodyDigest: revision.sourceBodyDigest,
      bodyConversion: 'none',
      links: [],
      contribution,
    });
    const step: PlannedRevisionAppend = { index, runId: this.runId, kind: 'revision.append', pageId, creationId, revision, body: contribution };
    this.plan.push(step);
    return step;
  }

  /** What an honest projection of the step would say of every active account, the named suspended ones and everyone. */
  async coverageOf(pageId: string): Promise<ImportPageAccessCoverage> {
    const step = this.plan.find((s): s is PlannedPageCreation => s.kind === 'page.create' && s.page.pageId === pageId);
    if (!step) throw new Error('unknown page');
    let bindings: readonly CanonicalPageAccessBinding[];
    if (step.policy.kind === 'own') bindings = step.policy.bindings;
    else {
      const head = await readCurrentPolicy(this.crowi, new Types.ObjectId(step.parentScope.policyId));
      if (!head) throw new Error('no parent policy');
      bindings = await readCurrentPolicyGrants(this.crowi, head);
    }
    const everyone = await readEveryoneRole(this.crowi);
    if (!everyone) throw new Error('no everyone');
    const everyoneHex = everyone._id.toHexString();
    const level = (userId: string | null, roleIds: readonly string[]): PagePermissionLevel =>
      evaluateBindingLevel({ userId, roleIds: new Set([...roleIds, everyoneHex]), claimPageIds: new Set() }, bindings, pageId);
    const User = this.crowi.model('User');
    const activeRows = await User.find({ status: User.STATUS_ACTIVE }).select('_id').sort({ _id: 1 }).lean<{ _id: Types.ObjectId }[]>().exec();
    const principals: ImportPageAccessCoverage['principals'][number][] = [];
    const listed: [string, 'active' | 'future-active'][] = [
      ...activeRows.map((row): [string, 'active'] => [row._id.toHexString(), 'active']),
      ...this.futureActive.map((userId): [string, 'future-active'] => [userId, 'future-active']),
    ];
    for (const [userId, mode] of listed) {
      const state = await readUserAuthorizationState(this.crowi, new Types.ObjectId(userId));
      const roleIds = state.roleIds.map((id) => id.toHexString()).sort();
      const roles = (await readAllActiveRoles(this.crowi, state.roleIds)).map((role) => role._id.toHexString());
      principals.push({
        userId,
        expectedGeneration: state.generation,
        expectedRoleIds: roleIds,
        expectedLevel: level(userId, roles),
        mode,
        ...this.overrides.get(userId),
      });
    }
    return {
      policyDigest: (step.policy.kind === 'own' ? step.policy.digest : step.policy.scope.manifestDigest) as ImportPageAccessCoverage['policyDigest'],
      principals,
      everyoneLevel: level(null, []),
    };
  }

  private actorAt(index: number, userId: string): ActorRoles {
    const adds = this.plan.filter((step): step is PlannedMembership => step.kind === 'membership.add' && step.userId === userId);
    let actor: ActorRoles = adds[0]?.before ?? { generation: 0, roleIds: [], createdAt: null };
    for (const step of adds) if (step.index <= index && step.disposition === 'add') actor = step.after;
    return actor;
  }

  person(overrides: Partial<PersonCreatePlan> = {}): PersonCreatePlan {
    const userId = hexId();
    const step: PersonCreatePlan = {
      index: this.plan.length,
      runId: this.runId,
      kind: 'person.create',
      userId,
      sourceRefDigest: DIGEST,
      username: uniqueName('imp'),
      name: 'Imported Person',
      auditOperationId: hexId(),
      ...overrides,
    };
    this.plan.push(step);
    return step;
  }

  mapPerson(expected: Extract<PlannedPerson, { kind: 'person.map' }>['expected']): PlannedPerson {
    const step: PlannedPerson = { index: this.plan.length, runId: this.runId, kind: 'person.map', expected };
    this.plan.push(step);
    return step;
  }

  role(overrides: Partial<RoleCreatePlan> = {}): RoleCreatePlan {
    const displayName = uniqueName('Imported Group ');
    const step: RoleCreatePlan = {
      index: this.plan.length,
      runId: this.runId,
      kind: 'role.create',
      roleId: hexId(),
      stateRevision: hexId(),
      displayName,
      normalizedName: displayName.toLowerCase(),
      description: 'from the source',
      color: null,
      order: 3,
      operationId: hexId(),
      idempotencyKey: `role-${hexId()}`,
      ...overrides,
    };
    this.plan.push(step);
    return step;
  }

  mapRole(expected: RoleIdentity): PlannedRole {
    const step: PlannedRole = { index: this.plan.length, runId: this.runId, kind: 'role.map', expected };
    this.plan.push(step);
    return step;
  }

  /** The add (or already-member) of one planned person to one planned Role, folding the person's earlier adds. */
  membership(userId: string, role: PlannedRole, overrides: Partial<PlannedMembership> = {}): PlannedMembership {
    const identity = plannedRoleIdentity(role);
    const before = overrides.before ?? this.actorAt(this.plan.length, userId);
    const already = before.roleIds.includes(identity.roleId);
    const step: PlannedMembership = {
      index: this.plan.length,
      runId: this.runId,
      kind: 'membership.add',
      userId,
      roleId: identity.roleId,
      role: identity,
      mappedRole: role.kind === 'role.map',
      before,
      after: already
        ? before
        : { generation: before.generation + 1, roleIds: [...before.roleIds, identity.roleId].sort(), createdAt: before.createdAt ?? EXECUTION_AT },
      relationBefore: null,
      disposition: already ? 'already-member' : 'add',
      operationId: hexId(),
      idempotencyKey: `member-${hexId()}`,
      existingPolicyUses: [],
      ...overrides,
    };
    this.plan.push(step);
    return step;
  }

  attachment(entry: AttachmentPlan): PlannedAttachment {
    const step: PlannedAttachment = { index: this.plan.length, runId: this.runId, kind: 'attachment.store', attachment: entry };
    this.plan.push(step);
    return step;
  }

  execute(step: PlannedStep, mode: ImportStepMode = 'apply', authority: ImportAuthority = this.open()): Promise<ImportStepResult> {
    if (step.kind === 'person.create' || step.kind === 'person.map') return executePersonStep(step, authority, mode);
    if (step.kind === 'membership.add') return executeMembershipStep(step, authority, mode);
    if (step.kind === 'attachment.store') return executeAttachmentStep(step, authority, mode);
    if (step.kind === 'page.create') return executePageCreationStep(step, authority, mode);
    if (step.kind === 'revision.append') return executeRevisionAppendStep(step, authority, mode);
    return executeRoleStep(step, authority, mode);
  }

  /** Run the next step the way the runner does: count it done only after it reported so. */
  async run(step: PlannedStep): Promise<ImportStepResult> {
    const result = await this.execute(step);
    if (result.kind === 'applied' || result.kind === 'already-applied') this.completedSteps = step.index + 1;
    return result;
  }
}

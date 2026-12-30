import { canonicalJson } from 'src/models/authorization-model-support';
import type { ImportAttachmentRepository } from 'src/repository/import-attachment-repository';
import type { ImportOrderedHistoryRepository } from 'src/repository/import-ordered-history-repository';
import type { ImportPageCreationRepository } from 'src/repository/import-page-creation-repository';
import type { ImportPeopleRolesRepository } from 'src/repository/import-people-roles-repository';
import type { PlannedAttachment } from './attachments';
import type { PreparedImportedRevision } from './body-preparation';
import type { PlannedRevisionAppend } from './ordered-history';
import type { ImportPageAccessCoverage, ImportPageExpectedProgress, PlannedPageCreation } from './page-publication';
import type { ActorRoles, ImportStepMode, PlannedMembership, PlannedPerson, PlannedRole } from './people-roles';
import type { BundleInput, LinkPlan, PlanRef, TargetFacts } from './plan-types';

/**
 * The permission to write import data. Only the core maintenance composition opens one (the boundary test pins that),
 * for one run of one accepted plan against one store; nothing built from a request, a plugin or a bundle is one.
 */

declare const importAuthorityBrand: unique symbol;
export type ImportAuthority = Readonly<{ [importAuthorityBrand]: true }>;

export type PlannedStep = PlannedPerson | PlannedRole | PlannedMembership | PlannedAttachment | PlannedPageCreation | PlannedRevisionAppend;

export type CoreImportSessionInput = Readonly<{
  storeIdentity: object;
  repository: ImportPeopleRolesRepository;
  planDigest: string;
  runId: string;
  executionAt: string;
  readAcceptedStep: (index: number) => Promise<PlannedStep | null>;
  /** Rejects when the run's claim no longer holds. */
  assertClaim: () => Promise<{ completedSteps: number; verifyOnly: boolean }>;
  expectedActorAt: (index: number, userId: string) => Promise<ActorRoles>;
  expectedPerson: (userId: string) => Promise<PlannedPerson | null>;
  expectedRole: (roleId: string) => Promise<PlannedRole | null>;
  isPlannedNewPolicy: (policyId: string) => boolean;
  attachmentRepository: ImportAttachmentRepository;
  bundle: BundleInput;
  upload: TargetFacts['upload'];
  /** Where an attachment's bytes are staged: the ordinary `crowi.tmpDir`. */
  tmpDir: string;
  pageCreationRepository: ImportPageCreationRepository;
  orderedHistoryRepository: ImportOrderedHistoryRepository;
  readAcceptedLinks: (ref: PlanRef) => Promise<readonly LinkPlan[]>;
  readPreparedRevision: (ref: PlanRef) => Promise<PreparedImportedRevision | null>;
  readPageExpectedProgress: (pageId: string, completedSteps: number) => Promise<ImportPageExpectedProgress>;
  readPageAccessCoverage: (pageId: string) => Promise<ImportPageAccessCoverage>;
  /** The target facts and the region a creation may write into; rejects with `ImportCreationTargetError`. */
  assertCreationTarget: (step: PlannedPageCreation, completedSteps: number) => Promise<void>;
}>;

declare const importStepContextBrand: unique symbol;
export type ImportStepContext = Readonly<{ [importStepContextBrand]: true }>;

export class ImportAuthorityError extends Error {
  readonly code = 'authority-invalid';

  constructor() {
    super('import authority is invalid');
    this.name = 'ImportAuthorityError';
  }
}

export type ImportStepInfo = Readonly<{
  session: CoreImportSessionInput;
  step: PlannedStep;
  mode: ImportStepMode;
  completedSteps: number;
  writable: boolean;
}>;

const sessions = new WeakMap<object, { input: CoreImportSessionInput; closed: boolean }>();
const contexts = new WeakMap<object, { authority: object; info: ImportStepInfo }>();

export type ImportResumeReadInfo = Readonly<{
  storeIdentity: object;
  runId: string;
  planDigest: string;
  completedSteps: number;
  verifyOnly: boolean;
}>;

declare const importResumeReadContextBrand: unique symbol;
export type ImportResumeReadContext = Readonly<{ [importResumeReadContextBrand]: true }>;

const resumeReads = new WeakMap<object, { authority: object; info: ImportResumeReadInfo }>();

export function openImportAuthority(input: CoreImportSessionInput): ImportAuthority {
  const { storeIdentity, repository, attachmentRepository, pageCreationRepository, orderedHistoryRepository } = input;
  if ([repository, attachmentRepository, pageCreationRepository, orderedHistoryRepository].some((port) => port.storeIdentity !== storeIdentity))
    throw new ImportAuthorityError();
  const authority = Object.freeze({}) as ImportAuthority;
  sessions.set(authority, { input: Object.freeze({ ...input }), closed: false });
  return authority;
}

export function closeImportAuthority(authority: ImportAuthority): void {
  const session = sessions.get(authority);
  if (session) session.closed = true;
}

function liveSession(authority: unknown): CoreImportSessionInput {
  const session = typeof authority === 'object' && authority !== null ? sessions.get(authority) : undefined;
  if (!session || session.closed) throw new ImportAuthorityError();
  return session.input;
}

async function readClaim(input: CoreImportSessionInput): Promise<{ completedSteps: number; verifyOnly: boolean }> {
  try {
    return await input.assertClaim();
  } catch {
    throw new ImportAuthorityError();
  }
}

export async function assertImportStep(authority: ImportAuthority, step: PlannedStep, mode: ImportStepMode): Promise<ImportStepContext> {
  const session = liveSession(authority);
  if (mode !== 'apply' && mode !== 'verify') throw new ImportAuthorityError();
  if (step.runId !== session.runId || !Number.isSafeInteger(step.index) || step.index < 0) throw new ImportAuthorityError();
  const accepted = await session.readAcceptedStep(step.index);
  if (!accepted || canonicalJson(accepted) !== canonicalJson(step)) throw new ImportAuthorityError();
  const claim = await readClaim(session);
  if (step.index > claim.completedSteps) throw new ImportAuthorityError();
  const writable = mode === 'apply' && !claim.verifyOnly && step.index === claim.completedSteps;
  const context = Object.freeze({}) as ImportStepContext;
  contexts.set(context, { authority, info: Object.freeze({ session, step: accepted, mode, completedSteps: claim.completedSteps, writable }) });
  return context;
}

/** A context that may only read the accepted step, whichever index it is at. */
export async function assertPageCreationResumeRead(authority: ImportAuthority, step: PlannedPageCreation): Promise<ImportStepContext> {
  const session = liveSession(authority);
  if (step.kind !== 'page.create' || step.runId !== session.runId || !Number.isSafeInteger(step.index) || step.index < 0) throw new ImportAuthorityError();
  const accepted = await session.readAcceptedStep(step.index);
  if (!accepted || canonicalJson(accepted) !== canonicalJson(step)) throw new ImportAuthorityError();
  const claim = await readClaim(session);
  const context = Object.freeze({}) as ImportStepContext;
  contexts.set(context, {
    authority,
    info: Object.freeze({ session, step: accepted, mode: 'verify', completedSteps: claim.completedSteps, writable: false }),
  });
  return context;
}

/** The run's own identity and claim, for the pending inventory; it grants no step and no write. */
export async function assertImportResumeRead(authority: ImportAuthority): Promise<ImportResumeReadContext> {
  const session = liveSession(authority);
  const claim = await readClaim(session);
  const context = Object.freeze({}) as ImportResumeReadContext;
  resumeReads.set(context, {
    authority,
    info: Object.freeze({ storeIdentity: session.storeIdentity, runId: session.runId, planDigest: session.planDigest, ...claim }),
  });
  return context;
}

/** The context's facts, after checking that the authority is still open and the claim still held. */
export async function readImportResumeReadContext(context: ImportResumeReadContext): Promise<ImportResumeReadInfo> {
  const entry = typeof context === 'object' && context !== null ? resumeReads.get(context) : undefined;
  if (!entry) throw new ImportAuthorityError();
  await readClaim(liveSession(entry.authority));
  return entry.info;
}

/** The checks a read port makes: an issued context, an open authority and a claim that still holds. */
export async function assertImportStepClaim(context: ImportStepContext): Promise<ImportStepInfo> {
  const info = readImportStepContext(context);
  await readClaim(info.session);
  return info;
}

export function readImportStepContext(context: ImportStepContext): ImportStepInfo {
  const entry = typeof context === 'object' && context !== null ? contexts.get(context) : undefined;
  if (!entry) throw new ImportAuthorityError();
  liveSession(entry.authority);
  return entry.info;
}

/** The same checks at every write entry: the authority is still open and the run still holds this very step. */
export async function assertWritableImportStep(context: ImportStepContext): Promise<ImportStepInfo> {
  const info = readImportStepContext(context);
  const claim = await readClaim(info.session);
  if (!info.writable || claim.verifyOnly || claim.completedSteps !== info.step.index) throw new ImportAuthorityError();
  return info;
}

/** The synchronous form of the above, for checks that run inside a model's own write path. */
export function assertLiveImportStep(context: ImportStepContext): ImportStepInfo {
  const info = readImportStepContext(context);
  if (!info.writable) throw new ImportAuthorityError();
  return info;
}

/** The only audit shape with no human actor: a data import's own row. */
export const SYSTEM_IMPORT_AUDIT_DETAIL = 'system-import';

export const IMPORT_ACTOR_KEY_PREFIX = 'system-import:';
export const IMPORT_ROLE_CREATE_COMMAND = 'import.roles.create';
export const IMPORT_MEMBERSHIP_ADD_COMMAND = 'import.roles.members.add';

/** Whether a stored operation claims to be an import one, by any of its markers. Validation is separate. */
export function isImportOperation(operation: { actorKey?: unknown; command?: unknown; intent?: unknown }): boolean {
  const { actorKey, command, intent } = operation;
  if (typeof actorKey === 'string' && actorKey.startsWith(IMPORT_ACTOR_KEY_PREFIX)) return true;
  if (typeof command === 'string' && command.startsWith('import.')) return true;
  return typeof intent === 'object' && intent !== null && 'importContext' in intent;
}

export type ImportIntentContext = { runId: string; planDigest: string; stepIndex: number; executionAt: string };

export const importIntentContextOf = (info: ImportStepInfo): ImportIntentContext => ({
  runId: info.session.runId,
  planDigest: info.session.planDigest,
  stepIndex: info.step.index,
  executionAt: info.session.executionAt,
});

/** Whether the live context is exactly the one this stored operation was accepted under. */
export function matchesImportOperation(
  context: ImportStepContext,
  operation: { _id: { toString(): string }; actorKey: string; command: string; idempotencyKey: string; intent: unknown },
): boolean {
  let info: ImportStepInfo;
  try {
    info = assertLiveImportStep(context);
  } catch {
    return false;
  }
  const { step } = info;
  if (step.kind !== 'role.create' && step.kind !== 'membership.add') return false;
  const command = step.kind === 'role.create' ? IMPORT_ROLE_CREATE_COMMAND : IMPORT_MEMBERSHIP_ADD_COMMAND;
  const intent = operation.intent;
  if (typeof intent !== 'object' || intent === null || !('importContext' in intent)) return false;
  return (
    operation.actorKey === `${IMPORT_ACTOR_KEY_PREFIX}${info.session.runId}` &&
    operation.command === command &&
    operation.idempotencyKey === step.idempotencyKey &&
    operation._id.toString() === step.operationId &&
    canonicalJson((intent as { importContext: unknown }).importContext) === canonicalJson(importIntentContextOf(info))
  );
}

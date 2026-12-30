import { type Digest, IMPORT_LIMITS } from '@crowi/import-contract';
import { CREATION_INTERNAL_PATH_PREFIX } from 'src/models/access-components';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, canonicalizeBindings, isLowercaseObjectIdHex } from 'src/models/page-access-canonical';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import type { PageCreationEvidence, PageCreationWriteOutcome } from 'src/repository/import-page-creation-repository';
import { anchorCandidatePaths } from 'src/service/page-access/anchor-resolver';
import type { ImportCreationValues, PlannedCreationPolicy, PlannedCreationScope } from 'src/service/page-access/import-creation';
import { createLogger } from 'src/util/logger';
import {
  assertImportStep,
  assertPageCreationResumeRead,
  type ImportAuthority,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
  readImportStepContext,
} from './authority';
import { matchesPreparedBody, type PreparedImportedRevision } from './body-preparation';
import type { ImportStepCode, ImportStepIdentity, ImportStepMode, ImportStepResult } from './people-roles';
import type { BodyContribution, LinkPlan, PagePlan, SelectedRevisionPlan } from './plan-types';

/**
 * Creates one planned Page with its first selected version so that only the planned readers ever see it. The work is
 * a fixed sequence of single-document writes; where it stopped is read back from the rows, and the next run of the
 * same plan finishes the same Page. Nothing here publishes a Page whose stored rows differ from the plan.
 */

export type { PlannedCreationPolicy, PlannedCreationScope };

export type PlannedPageCreation = ImportStepIdentity &
  Readonly<{
    kind: 'page.create';
    page: PagePlan;
    seed: SelectedRevisionPlan;
    body: BodyContribution;
    parentScope: PlannedCreationScope;
    policy: PlannedCreationPolicy;
  }>;

export type ImportPageExpectedProgress = Readonly<{ latestCompleted: SelectedRevisionPlan; nextInFlight: SelectedRevisionPlan | null }>;

export type ImportPageAccessCoverage = Readonly<{
  policyDigest: Digest;
  principals: readonly Readonly<{
    userId: string;
    expectedGeneration: number;
    expectedRoleIds: readonly string[];
    expectedLevel: PagePermissionLevel;
    mode: 'active' | 'future-active';
  }>[];
  everyoneLevel: PagePermissionLevel;
}>;

export type ImportResumeOwnedRows = Readonly<{ pageIds: readonly string[]; operationIds: readonly string[] }>;

/** A refusal of the injected target check: the leaf answers it as a conflict under its code and writes nothing. */
export class ImportCreationTargetError extends Error {
  constructor(readonly code: ImportStepCode) {
    super('import creation target refused');
    this.name = 'ImportCreationTargetError';
  }
}

type Stop = { stop: 'conflict' | 'recovery-required'; code: ImportStepCode };
const conflict = (code: ImportStepCode): Stop => ({ stop: 'conflict', code });
const recovery = (code: ImportStepCode): Stop => ({ stop: 'recovery-required', code });

/** The plan, not the store, is wrong. */
class PlanValueError extends Error {}
const check = (valid: boolean): void => {
  if (!valid) throw new PlanValueError();
};

const MAX_PATH_BYTES = 1024;
const MAX_BINDINGS = 256;
/** How often the same observed state may repeat before the run gives up on it. */
const MAX_SAME_STATE = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[\x20-\x7e]{1,256}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const isDigest = (value: unknown): boolean => typeof value === 'string' && SHA256.test(value);
const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');
const isIso = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const hasControlCharacter = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

const scopeValues = (scope: PlannedCreationScope): PlannedCreationScope => ({
  anchorPageId: scope.anchorPageId,
  policyId: scope.policyId,
  headRevision: scope.headRevision,
  authorizationEpoch: scope.authorizationEpoch,
  manifestDigest: scope.manifestDigest,
});

/** The values preparation, publication, resume and comparison all create from: the accepted step and the plan's digest only. */
export function importCreationValuesOf(step: PlannedPageCreation, planDigest: string): ImportCreationValues {
  const { policy } = step;
  return {
    runId: step.runId,
    stepIndex: step.index,
    planDigest,
    creationKey: step.page.creationKey,
    pageId: step.page.pageId,
    creationId: step.page.creationId,
    seedRevisionId: step.seed.revisionId,
    seedStageId: step.seed.stageId,
    requestedPath: step.page.path,
    creatorId: step.page.creatorId,
    authorId: step.seed.authorId,
    createdAt: step.page.createdAt,
    seedCreatedAt: step.seed.createdAt,
    parentScope: scopeValues(step.parentScope),
    policy:
      policy.kind === 'inherit'
        ? { kind: 'inherit', scope: scopeValues(policy.scope) }
        : {
            kind: 'own',
            allocation: {
              pageRef: policy.allocation.pageRef,
              policyId: policy.allocation.policyId,
              headRevision: policy.allocation.headRevision,
              manifestId: policy.allocation.manifestId,
              operationId: policy.allocation.operationId,
              idempotencyKey: policy.allocation.idempotencyKey,
            },
            bindings: policy.bindings.map(({ principalType, principalId, level }) => ({ principalType, principalId, level }) as CanonicalPageAccessBinding),
            digest: policy.digest,
            managerlessConfirmed: policy.managerlessConfirmed,
          },
  };
}

/** The policy the published Page points at. */
export const finalPolicyIdOf = (step: PlannedPageCreation): string =>
  step.policy.kind === 'own' ? step.policy.allocation.policyId : step.parentScope.policyId;

/** The id of the one audit row: the own policy's operation, or the creation itself when the Page inherits. */
export const auditOperationIdOf = (step: PlannedPageCreation): string =>
  step.policy.kind === 'own' ? step.policy.allocation.operationId : step.page.creationId;

function checkScope(scope: PlannedCreationScope, pageId: string): void {
  check(scope.anchorPageId === null || (isLowercaseObjectIdHex(scope.anchorPageId) && scope.anchorPageId !== pageId));
  check(isLowercaseObjectIdHex(scope.policyId) && isLowercaseObjectIdHex(scope.headRevision));
  check(Number.isSafeInteger(scope.authorizationEpoch) && scope.authorizationEpoch > 0 && isDigest(scope.manifestDigest));
}

function checkStep(step: PlannedPageCreation): void {
  const { page, seed, body, policy, parentScope } = step;
  for (const id of [page.pageId, page.creationId, page.creatorId, seed.revisionId, seed.stageId, seed.authorId, seed.historyEntryId]) {
    check(isLowercaseObjectIdHex(id));
  }
  check(KEY.test(page.creationKey) && KEY.test(seed.revisionKey) && UUID.test(seed.historyOperationId));
  check(seed.pageRef === page.ref && seed.selected === true && seed.sequence === 1 && seed.parentRevisionId === null);
  check(page.internalPath === `${CREATION_INTERNAL_PATH_PREFIX}${page.pageId}`);
  check(page.path.startsWith('/') && bytes(page.path) <= MAX_PATH_BYTES && page.path === page.path.normalize('NFC') && !hasControlCharacter(page.path));
  check(anchorCandidatePaths(page.path).length > 0 || page.path === '/');
  check(isIso(page.createdAt) && isIso(seed.createdAt) && typeof seed.dateKnown === 'boolean');
  check(body.ref === seed.ref);
  checkScope(parentScope, page.pageId);
  if (policy.kind === 'inherit') {
    check(same(policy.scope, parentScope));
    return;
  }
  const { allocation } = policy;
  check(policy.kind === 'own' && allocation.pageRef === page.ref && KEY.test(allocation.idempotencyKey));
  for (const id of [allocation.policyId, allocation.headRevision, allocation.manifestId, allocation.operationId]) check(isLowercaseObjectIdHex(id));
  check(policy.bindings.length <= MAX_BINDINGS && typeof policy.managerlessConfirmed === 'boolean');
  check(canonicalizeBindings(policy.bindings).digest === policy.digest);
}

/**
 * Whether a prepared version is exactly the planned one: its identity, the accepted links and the digests of its body
 * and metadata. The first and every later version of a Page are checked by this; only the parent and the ordinal differ.
 */
export function checkPreparedImportedRevision(
  prepared: PreparedImportedRevision,
  planned: Readonly<{ revision: SelectedRevisionPlan; path: string; parentRevisionId: string | null; sequence: number }>,
  contribution: BodyContribution,
  links: readonly LinkPlan[],
): boolean {
  const { revision, path } = planned;
  if (prepared.revisionId !== revision.revisionId || prepared.pageRef !== revision.pageRef || prepared.path !== path) return false;
  if (prepared.authorId !== revision.authorId || prepared.createdAt !== revision.createdAt || prepared.dateKnown !== revision.dateKnown) return false;
  if (prepared.parentRevisionId !== planned.parentRevisionId || prepared.sequence !== planned.sequence) return false;
  if (prepared.type !== 'snapshot' || prepared.format !== 'markdown' || prepared.contentType !== 'markdown') return false;
  if (!matchesPreparedBody(prepared, contribution, links)) return false;
  const size = bytes(prepared.body);
  return (
    size > 0 &&
    size <= IMPORT_LIMITS.bodyBytes &&
    contribution.metadataWithinBudget === true &&
    sha256Hex(Buffer.from(prepared.body, 'utf8')) === contribution.bodySha256 &&
    sha256Hex(Buffer.from(JSON.stringify(prepared.meta), 'utf8')) === contribution.metaSha256
  );
}

/** The projection of the plan's access onto this step, which the run makes and this leaf only compares. */
function checkCoverage(step: PlannedPageCreation, coverage: ImportPageAccessCoverage): void {
  check(coverage.policyDigest === (step.policy.kind === 'own' ? step.policy.digest : step.policy.scope.manifestDigest));
  const userIds = new Set<string>();
  for (const principal of coverage.principals) {
    check(isLowercaseObjectIdHex(principal.userId) && !userIds.has(principal.userId));
    check(principal.expectedRoleIds.every(isLowercaseObjectIdHex));
    userIds.add(principal.userId);
  }
}

export type PageCreationState =
  | { state: 'R-1' | 'R-2' | 'R-3' | 'R-4' | 'R-5' | 'R-6' | 'R-7' | 'R-8'; stagedPublished: boolean }
  /** `unjudged`: what would decide it could not be read, so it needs recovery rather than a changed plan. */
  | { state: 'R-0' | 'R-9'; code: ImportStepCode; stagedPublished: boolean; unjudged?: true };

/**
 * The observed state of one planned creation, the first matching row of the table. A row that disagrees with the
 * plan is `R-0` under its own code; a combination no correct run leaves behind is `R-9`.
 */
export function classifyPageCreationEvidence(step: PlannedPageCreation, evidence: PageCreationEvidence): PageCreationState {
  const { seed, page, history, operation: o, manifest: m, grants: g, policy: h, audit: a } = evidence;
  const stagedPublished = page.kind === 'own' && page.state === 'published' && seed.kind === 'own' && seed.staged;
  const refuse = (state: 'R-0' | 'R-9', code: ImportStepCode, unjudged?: true): PageCreationState => ({
    state,
    code,
    stagedPublished,
    ...(unjudged && { unjudged }),
  });
  const at = (state: 'R-1' | 'R-2' | 'R-3' | 'R-4' | 'R-5' | 'R-6' | 'R-7' | 'R-8'): PageCreationState => ({ state, stagedPublished });

  for (const row of [page, seed, o, m, g, h, a]) if (row.kind === 'foreign' || row.kind === 'corrupt') return refuse('R-0', row.code);
  if (evidence.region !== 'clear') return refuse('R-0', 'page-path-conflict');
  if (evidence.scope === 'changed') return refuse('R-0', 'creation-scope-changed');
  if (evidence.scope === 'model-required') return refuse('R-0', 'page-permission-model-required');
  if (evidence.scope === 'unreadable') return refuse('R-0', 'policy-snapshot-conflict', true);

  const own = step.policy.kind === 'own';
  const absent = (...rows: readonly { kind: string }[]) => rows.every((row) => row.kind === 'absent');

  if (page.kind !== 'own') {
    if (absent(seed, o, m, g, h, a)) return at('R-1');
    if (seed.kind === 'own' && seed.staged && absent(o, m, g, h, a)) return at('R-2');
    return refuse('R-9', 'receipt-conflict');
  }
  if (seed.kind !== 'own') return refuse('R-9', 'creation-seed-conflict');

  if (page.state === 'prepared') {
    if (!seed.staged || history !== 'untracked') return refuse('R-9', 'receipt-conflict');
    if (absent(o, m, g, h, a)) return at('R-3');
    if (!own || o.kind !== 'own' || o.state !== 'pending' || a.kind !== 'absent') return refuse('R-9', 'receipt-conflict');
    if (absent(m, g, h)) return at('R-4');
    if (m.kind === 'own' && h.kind === 'absent') {
      if (m.state === 'writing') return at('R-4');
      return g.kind === 'own' && g.complete ? at('R-4') : refuse('R-9', 'policy-snapshot-conflict');
    }
    return m.kind === 'own' && m.state === 'complete' && g.kind === 'own' && g.complete && h.kind === 'own'
      ? at('R-5')
      : refuse('R-9', 'policy-snapshot-conflict');
  }

  const policyOk = own ? m.kind === 'own' && m.state === 'complete' && g.kind === 'own' && g.complete && h.kind === 'own' : absent(m, g, h);
  if (!policyOk) return refuse('R-9', 'policy-snapshot-conflict');
  // Own: the operation is pending until the audit; inherit: there is none.
  const open = own ? o.kind === 'own' && o.state === 'pending' : o.kind === 'absent';

  if (seed.staged) {
    return (history === 'Q-1' || history === 'Q-2' || history === 'Q-3') && open && a.kind === 'absent' ? at('R-6') : refuse('R-9', 'page-history-incomplete');
  }
  if (history === 'Q-1' || history === 'Q-2') return open && a.kind === 'absent' ? at('R-6') : refuse('R-9', 'page-history-incomplete');
  if (history !== 'Q-3') return refuse('R-9', 'page-history-incomplete');

  const done = a.kind === 'own' && (own ? o.kind === 'own' && o.state === 'succeeded' && o.invalidationAccepted : o.kind === 'absent');
  if (done) return at('R-8');
  if (own) return o.kind === 'own' && o.state === 'pending' ? at('R-7') : refuse('R-9', 'operation-conflict');
  return o.kind === 'absent' && a.kind === 'absent' ? at('R-7') : refuse('R-9', 'operation-conflict');
}

type Refusal = Extract<PageCreationState, { code: ImportStepCode }>;
const refusalOf = (refused: Refusal): Stop => (refused.unjudged ? recovery(refused.code) : conflict(refused.code));

/** What a step that may not write reports when it is not done, or was recorded done and has changed. */
function unfinished(info: ImportStepInfo, step: PlannedPageCreation, observed: PageCreationState): Stop {
  if (observed.stagedPublished) return recovery('page-history-incomplete');
  if ('code' in observed) return refusalOf(observed);
  if (step.index < info.completedSteps) return conflict(observed.state === 'R-1' || observed.state === 'R-2' ? 'target-missing' : 'receipt-conflict');
  return recovery(observed.state === 'R-6' ? 'page-history-incomplete' : 'operation-missing');
}

const targetsOf = (step: PlannedPageCreation) => ({ targetId: step.page.pageId, operationId: auditOperationIdOf(step) });

function outcomeOfError(err: unknown): Stop {
  if (err instanceof ImportAuthorityError) return conflict('authority-invalid');
  if (err instanceof PlanValueError) return conflict('plan-value-invalid');
  if (err instanceof ImportCreationTargetError) return conflict(err.code);
  // The message, stack and values of a failure are never reported: they can quote the plan's pages and people.
  return recovery('storage-error');
}

function report(step: PlannedPageCreation, stop: Stop): Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }> {
  const target = targetsOf(step);
  createLogger('crowi:service:import').warn('import step stopped', { index: step.index, kind: step.kind, code: stop.code, ...target });
  return { kind: stop.stop, code: stop.code, ...target };
}

interface Run {
  context: ImportStepContext;
  info: ImportStepInfo;
  step: PlannedPageCreation;
}

function prepareRun(context: ImportStepContext): Run {
  const info = readImportStepContext(context);
  const step = info.step as PlannedPageCreation;
  checkStep(step);
  return { context, info, step };
}

const observe = async ({ context, info, step }: Run): Promise<PageCreationState> =>
  classifyPageCreationEvidence(step, await info.session.pageCreationRepository.readEvidence(context, step));

async function runCreation(run: Run): Promise<Stop | { wrote: boolean }> {
  const { context, info, step } = run;
  const { session } = info;
  const repository = session.pageCreationRepository;
  const links = await session.readAcceptedLinks(step.seed.ref);
  const prepared = await session.readPreparedRevision(step.seed.ref);
  if (!prepared) throw new PlanValueError();
  check(checkPreparedImportedRevision(prepared, { revision: step.seed, path: step.page.path, parentRevisionId: null, sequence: 1 }, step.body, links));
  checkCoverage(step, await session.readPageAccessCoverage(step.page.pageId));

  const accessStop = async (): Promise<Stop | null> => {
    const access = await repository.verifyAccess(context, step, 'published');
    if (access.kind === 'verified') return null;
    return access.kind === 'mismatch' ? conflict('page-access-mismatch') : recovery('storage-error');
  };

  let wrote = false;
  let previous = '';
  let repeats = 0;
  for (;;) {
    const observed = await observe(run);
    if (observed.state === 'R-8') return (await accessStop()) ?? { wrote };
    if (!info.writable) return unfinished(info, step, observed);
    if ('code' in observed) return refusalOf(observed);

    const key = JSON.stringify(observed);
    repeats = key === previous ? repeats + 1 : 0;
    if (repeats >= MAX_SAME_STATE) return recovery('storage-error');
    previous = key;

    // Every write follows a fresh target check.
    await session.assertCreationTarget(step, info.completedSteps);
    const own = step.policy.kind === 'own';
    let result: PageCreationWriteOutcome;
    if (observed.state === 'R-1' || observed.state === 'R-2') result = await repository.prepare(context, step, prepared);
    else if ((observed.state === 'R-3' && own) || observed.state === 'R-4') result = await repository.ensureOwnPolicy(context, step);
    else if (observed.state === 'R-3' || observed.state === 'R-5') result = await repository.publish(context, step);
    else if (observed.state === 'R-6') result = await repository.settleSeed(context, step);
    else {
      const stop = await accessStop();
      if (stop) return stop;
      result = await repository.settleAudit(context, step);
    }
    if (result.kind !== 'ok') return { stop: result.kind, code: result.code };
    wrote = true;
  }
}

export async function executePageCreationStep(step: PlannedPageCreation, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  let outcome: Stop | { wrote: boolean };
  try {
    const context = await assertImportStep(authority, step, mode);
    outcome = await runCreation(await prepareRun(context));
  } catch (err) {
    outcome = outcomeOfError(err);
  }
  if ('stop' in outcome) return report(step, outcome);
  return { kind: outcome.wrote ? 'applied' : 'already-applied', ...targetsOf(step) };
}

/** Whether a resume may start from what the rows hold now. Writes nothing. */
export async function checkPageCreationResume(
  step: PlannedPageCreation,
  authority: ImportAuthority,
): Promise<{ kind: 'untouched' | 'resumable' | 'complete' } | Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }>> {
  try {
    const run = await prepareRun(await assertPageCreationResumeRead(authority, step));
    const observed = await observe(run);
    const { completedSteps } = run.info;
    if (step.index > completedSteps) {
      if (observed.state === 'R-1') return { kind: 'untouched' };
      return report(step, 'code' in observed ? refusalOf(observed) : conflict('receipt-conflict'));
    }
    if (observed.state === 'R-8') return { kind: 'complete' };
    if ('code' in observed || step.index < completedSteps) return report(step, unfinished(run.info, step, observed));
    return { kind: observed.state === 'R-1' ? 'untouched' : 'resumable' };
  } catch (err) {
    return report(step, outcomeOfError(err));
  }
}

const NO_ROWS: ImportResumeOwnedRows = Object.freeze({ pageIds: Object.freeze([]), operationIds: Object.freeze([]) });

/** The exact rows the current step's own half-finished creation holds, for the pending inventory to leave out. */
export async function readImportResumeOwnedRows(
  step: PlannedPageCreation,
  authority: ImportAuthority,
): Promise<{ kind: 'owned'; owned: ImportResumeOwnedRows } | Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }>> {
  try {
    const run = await prepareRun(await assertPageCreationResumeRead(authority, step));
    if (step.index !== run.info.completedSteps) return report(step, conflict('authority-invalid'));
    const evidence = await run.info.session.pageCreationRepository.readEvidence(run.context, step);
    const observed = classifyPageCreationEvidence(step, evidence);
    if ('code' in observed) return report(step, unfinished(run.info, step, observed));
    if (observed.state === 'R-1' || observed.state === 'R-8') return { kind: 'owned', owned: NO_ROWS };
    const pageIds = evidence.page.kind === 'own' && evidence.page.state === 'prepared' ? [step.page.pageId] : [];
    const operationIds =
      step.policy.kind === 'own' && evidence.operation.kind === 'own' && evidence.operation.state === 'pending' ? [step.policy.allocation.operationId] : [];
    return { kind: 'owned', owned: Object.freeze({ pageIds: Object.freeze(pageIds), operationIds: Object.freeze(operationIds) }) };
  } catch (err) {
    return report(step, outcomeOfError(err));
  }
}

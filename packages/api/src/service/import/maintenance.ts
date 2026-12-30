/**
 * Who may write one import run, what an operator can see of it, how a claim left by a dead process is freed, and the
 * execution of an accepted plan under that claim. Status, recovery and discard work on the run repository alone and
 * never take a bundle or a plan.
 *
 * A claim has no expiry: only the death of its process, or the operator for another host, frees it.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import type { Digest } from '@crowi/import-contract';
import type { ImportRunTargetReader } from 'src/repository/import-plan-target-repository';
import {
  type ImportClaim,
  type ImportRunId,
  type ImportRunRecord,
  type ImportRunRepository,
  ImportRunRepositoryError,
  type ImportRunSummary,
} from 'src/repository/import-run-repository';
import { type CoreImportSessionInput, closeImportAuthority, type ImportAuthority, ImportAuthorityError, openImportAuthority } from './authority';
import { type ImportFinishChecks, type ImportFinishCode, type ImportFinishOutcome, ImportFinishStageError, runImportFinish } from './import-finish';
import type { ImportCheckCode } from './import-finish-checks';
import { buildImportFinishReport, type ImportFinishReport } from './import-finish-report';
import { buildImportRunBound, importRunIdentityOf } from './import-run-bound';
import { buildImportRunReport, type ImportRunReport, type ImportStatusReport } from './import-run-report';
import {
  checkImportResumeTarget,
  dispatchImportStep,
  type ImportRunSession,
  type RunStepResult,
  verifyUnfinishedImport,
  verifyWrittenImport,
} from './import-run-steps';
import type { ImportStepCode } from './people-roles';
import { ImportPlanError } from './plan-file';
import type { BundleInput, ImportPlan, ImportPlanProviders, StepKind } from './plan-types';
import { checkImportFixedTarget } from './target-check';
import { recheckImportPlan, type ValidatedImportInput, validateAcceptedImportInput } from './target-plan';

export type ImportRunIdentity = Readonly<{
  runId: ImportRunId;
  sourceIdentityDigest: Digest;
  bundleDigest: Digest;
  planDigest: Digest;
  buildVersion: string;
  summary: ImportRunSummary;
}>;
export type ImportRunReadContext = Readonly<{ runs: ImportRunRepository }>;
export type DiscardImportInput = Readonly<{ runId: ImportRunId }>;
export type RecoverImportInput = Readonly<{ runId: ImportRunId; oldToken: string; confirmProcessEnded: true }>;
export type ImportRunCode =
  | ImportStepCode
  | 'interrupted'
  | 'claim-held'
  | 'claim-abandoned'
  | 'claim-unknown'
  | 'claim-lost'
  | 'run-missing'
  | 'run-invalid'
  | 'different-plan'
  | 'other-run-unfinished'
  | 'different-build'
  | 'source-already-used'
  | 'target-unusable'
  | 'input-invalid'
  | 'not-written'
  | 'already-written'
  | 'restore-required'
  | 'read-back-failed'
  | 'target-operation-busy'
  | 'page-permission-model-required';
export type ImportRunResult =
  | { kind: 'written' | 'verified' | 'recovered' | 'discarded'; report: ImportRunReport }
  | { kind: 'stopped'; code: ImportRunCode; report: ImportRunReport };

export type ImportRunClaimResult =
  | { kind: 'claimed'; row: ImportRunRecord; token: string }
  | { kind: 'stopped'; code: ImportRunCode; holder: ImportRunRecord | null };

const PROCESS_STARTED_AT = new Date(Math.floor(Date.now() - process.uptime() * 1000)).toISOString();

const newClaim = (): ImportClaim => ({
  active: true,
  token: randomUUID(),
  host: os.hostname(),
  pid: process.pid,
  processStartedAt: PROCESS_STARTED_AT,
});

/** How far the clock may have been corrected since the claim, before a restart is taken as the later of the two. */
const RESTART_MARGIN_MS = 60_000;

/** Nothing from before the machine's last restart still runs. A PID reused since then reads as running, which keeps the claim. */
export function probeImportClaim(claim: ImportClaim): 'running' | 'ended' | 'unknown' {
  if (claim.host !== os.hostname()) return 'unknown';
  const bootedAt = Date.now() - os.uptime() * 1000;
  if (bootedAt - Date.parse(claim.processStartedAt) > RESTART_MARGIN_MS) return 'ended';
  try {
    process.kill(claim.pid, 0);
    return 'running';
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'EPERM') return 'running';
    return code === 'ESRCH' ? 'ended' : 'unknown';
  }
}

const CLAIM_CODES = { running: 'claim-held', ended: 'claim-abandoned', unknown: 'claim-unknown' } as const;

const hasStarted = (row: ImportRunRecord): boolean => row.state === 'writing' || row.state === 'written';

/** The repository's own codes, in the run's vocabulary. Anything else is a defect and is thrown on. */
function codeOfFailure(err: unknown): ImportRunCode {
  if (!(err instanceof ImportRunRepositoryError)) throw err;
  return err.code === 'index-missing' ? 'target-unusable' : err.code;
}

const byRunId = (a: ImportRunRecord, b: ImportRunRecord): number => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0);

/** The started run that keeps every other one from starting; the first by run id when there are several. */
async function otherStartedRun(runs: ImportRunRepository, runId: ImportRunId): Promise<ImportRunRecord | null> {
  const rows = await runs.list();
  return rows.filter((row) => row.runId !== runId && hasStarted(row)).sort(byRunId)[0] ?? null;
}

type Refusal = { code: ImportRunCode; holder: ImportRunRecord | null };

/** Why the run may not be claimed, judged in the order the reasons have to be reported in. */
async function refusalOf(identity: ImportRunIdentity, row: ImportRunRecord | null, runs: ImportRunRepository): Promise<Refusal | null> {
  if (row === null) {
    const sameSource = await runs.readBySource(identity.sourceIdentityDigest);
    if (sameSource) return { code: 'source-already-used', holder: sameSource };
    const other = await otherStartedRun(runs, identity.runId);
    return other ? { code: 'other-run-unfinished', holder: other } : null;
  }
  if (row.planDigest !== identity.planDigest) return { code: 'different-plan', holder: row };
  if (row.buildVersion !== identity.buildVersion) return { code: 'different-build', holder: row };
  if (
    row.sourceIdentityDigest !== identity.sourceIdentityDigest ||
    row.bundleDigest !== identity.bundleDigest ||
    !isDeepStrictEqual(row.summary, identity.summary)
  ) {
    return { code: 'run-invalid', holder: row };
  }
  if (row.claim) return { code: CLAIM_CODES[probeImportClaim(row.claim)], holder: row };
  if (row.state === 'unstarted') {
    const other = await otherStartedRun(runs, identity.runId);
    if (other) return { code: 'other-run-unfinished', holder: other };
  }
  return null;
}

/** A write that did not apply is classified from a fresh read, and never retried in the same call. */
async function mismatchOf(identity: ImportRunIdentity, existed: boolean, runs: ImportRunRepository): Promise<Refusal> {
  const claimed = await runs.readClaimed();
  if (claimed?.claim) return { code: CLAIM_CODES[probeImportClaim(claimed.claim)], holder: claimed };
  if (!existed) {
    const sameSource = await runs.readBySource(identity.sourceIdentityDigest);
    if (sameSource) return { code: 'source-already-used', holder: sameSource };
  }
  return { code: 'claim-lost', holder: null };
}

export async function acquireImportRunClaim(identity: ImportRunIdentity, ctx: ImportRunReadContext): Promise<ImportRunClaimResult> {
  const { runs } = ctx;
  try {
    const row = await runs.read(identity.runId);
    const refusal = await refusalOf(identity, row, runs);
    if (refusal) return { kind: 'stopped', ...refusal };

    const claim = newClaim();
    const written = row
      ? await runs.claim(row.runId, row.planDigest, row.state, row.completedSteps, claim)
      : await runs.insert({ ...identity, state: 'unstarted', completedSteps: 0, claim, lastStop: null });
    if (written === 'mismatch') return { kind: 'stopped', ...(await mismatchOf(identity, row !== null, runs)) };

    const claimed = await runs.assertClaim(identity.runId, identity.planDigest, claim.token);
    return { kind: 'claimed', row: claimed, token: claim.token };
  } catch (err) {
    return { kind: 'stopped', code: codeOfFailure(err), holder: null };
  }
}

const reportOf = (row: ImportRunRecord | null, code: ImportRunCode | null, runId?: ImportRunId): ImportRunReport =>
  buildImportRunReport(row, {
    runId,
    code,
    currentStop: null,
    claimState: row?.claim ? probeImportClaim(row.claim) : null,
  });

/** Nothing about the stored data is guessed when it cannot be read. */
const unreadableReport = (runId: ImportRunId | null, code: ImportRunCode): ImportRunReport => ({
  ...buildImportRunReport(null, { runId: runId ?? undefined, code, currentStop: null, claimState: null }),
  state: 'unknown',
});

const statusOf = (row: ImportRunRecord): ImportRunReport => {
  const claimState = row.claim ? probeImportClaim(row.claim) : null;
  return buildImportRunReport(row, { code: claimState && CLAIM_CODES[claimState], currentStop: null, claimState });
};

/** Reads only. */
export async function readImportStatus(input: Readonly<{ runId?: ImportRunId }>, ctx: ImportRunReadContext): Promise<ImportStatusReport> {
  const { runId } = input;
  try {
    if (runId !== undefined) {
      const row = await ctx.runs.read(runId);
      return { runs: [row ? statusOf(row) : reportOf(null, 'run-missing', runId)] };
    }
    return { runs: [...(await ctx.runs.list())].sort(byRunId).map(statusOf) };
  } catch (err) {
    return { runs: [unreadableReport(runId ?? null, codeOfFailure(err))] };
  }
}

const stopped = (code: ImportRunCode, report: ImportRunReport): ImportRunResult => ({ kind: 'stopped', code, report });

/** Frees the claim of a process that is confirmed to be gone. The run's state is left as it is. */
export async function recoverImportClaim(input: RecoverImportInput, ctx: ImportRunReadContext): Promise<ImportRunResult> {
  const { runId, oldToken } = input;
  let row: ImportRunRecord | null = null;
  const refuse = (code: ImportRunCode) => stopped(code, reportOf(row, code, runId));
  try {
    row = await ctx.runs.read(runId);
    if (!row) return refuse('run-missing');
    const { claim } = row;
    if (!claim || claim.token !== oldToken) return refuse('claim-lost');
    if (input.confirmProcessEnded !== true) return refuse('input-invalid');
    // Another host cannot be probed, so there the operator's confirmation is the only evidence.
    if (claim.host === os.hostname()) {
      const processState = probeImportClaim(claim);
      if (processState !== 'ended') return refuse(CLAIM_CODES[processState]);
    }
    // A run with every step done has no step to have stopped at.
    const lastStop = { stepIndex: row.completedSteps < row.summary.totalSteps ? row.completedSteps : null, code: 'claim-abandoned' };
    if ((await ctx.runs.recover(runId, row.planDigest, oldToken, row.completedSteps, lastStop)) === 'mismatch') return refuse('claim-lost');
    return { kind: 'recovered', report: reportOf({ ...row, claim: null, lastStop }, null) };
  } catch (err) {
    const code = codeOfFailure(err);
    return stopped(code, unreadableReport(runId, code));
  }
}

/** Removes the record of a run that never started writing. Nothing but the record itself is ever deleted. */
export async function discardUnstartedImport(input: DiscardImportInput, ctx: ImportRunReadContext): Promise<ImportRunResult> {
  const { runId } = input;
  let row: ImportRunRecord | null = null;
  const refuse = (code: ImportRunCode) => stopped(code, reportOf(row, code, runId));
  try {
    row = await ctx.runs.read(runId);
    if (!row) return refuse('run-missing');
    if (row.state !== 'unstarted') return refuse('restore-required');
    if (row.claim) return refuse(CLAIM_CODES[probeImportClaim(row.claim)]);
    const claim = newClaim();
    if ((await ctx.runs.claim(runId, row.planDigest, 'unstarted', row.completedSteps, claim)) === 'mismatch') return refuse('claim-lost');
    if ((await ctx.runs.discard(runId, claim.token, row.completedSteps)) === 'mismatch') return refuse('claim-lost');
    return { kind: 'discarded', report: { ...reportOf(row, null), state: 'absent' } };
  } catch (err) {
    const code = codeOfFailure(err);
    return stopped(code, unreadableReport(runId, code));
  }
}

// ---------------------------------------------------------------------------------------------
// Running an accepted plan
// ---------------------------------------------------------------------------------------------

export type ImportRunInput = Readonly<{ bundleDir: string; planFile: string; planDigest: Digest; stopSignal?: AbortSignal }>;

/** What the core's maintenance composition gives a run. It is never made from a request, a plugin or a bundle. */
export type ImportRunContext = Readonly<{
  runs: ImportRunRepository;
  assertRunIndexes: () => Promise<void>;
  target: ImportRunTargetReader;
  providers: ImportPlanProviders;
  buildVersion: string;
  storageRegistered: boolean;
  storeIdentity: object;
  openSession: (
    plan: Readonly<ImportPlan>,
    bundle: BundleInput,
    assertClaim: CoreImportSessionInput['assertClaim'],
    stopSignal?: AbortSignal,
  ) => Promise<ImportRunSession>;
  stoppedWritersConfirmed: true;
  openFinishChecks: (input: { plan: Readonly<ImportPlan>; stopSignal?: AbortSignal; charge: (bytes: number) => void }) => ImportFinishChecks;
}>;

declare const importFinishHandoffBrand: unique symbol;
/** An opaque value of this process, taken once by the finishing that follows the same `applyImport`. */
export type ImportFinishHandoff = Readonly<{ [importFinishHandoffBrand]: true }>;
export type ImportFinishHandoffContent = Readonly<{ input: ValidatedImportInput; verified: boolean }>;

/** The finishing knows no run id before it has read a bundle; the plan digest names one plan. */
type HandoffKey = Readonly<{ planDigest: Digest; ctx: ImportRunContext }>;

const handoffs = new WeakMap<ImportFinishHandoff, HandoffKey & Readonly<{ content: ImportFinishHandoffContent }>>();

function issueHandoff(key: HandoffKey, content: ImportFinishHandoffContent): ImportFinishHandoff {
  const handoff = Object.freeze({}) as ImportFinishHandoff;
  handoffs.set(handoff, { ...key, content });
  return handoff;
}

/** For the finishing alone: the content once, and only for the very plan and context it was issued to. */
export function takeImportFinishHandoff(handoff: ImportFinishHandoff, key: HandoffKey): ImportFinishHandoffContent | null {
  const found = handoffs.get(handoff);
  if (!found || found.planDigest !== key.planDigest || found.ctx !== key.ctx) return null;
  handoffs.delete(handoff);
  return found.content;
}

/** Every code a stored stop of a run may carry; the finishing adds its own. */
const RUN_CODES: Readonly<Record<ImportRunCode, true>> = {
  'authority-invalid': true,
  'plan-value-invalid': true,
  'target-missing': true,
  'target-changed': true,
  'identity-taken': true,
  'role-name-taken': true,
  'role-reserved': true,
  'role-limit': true,
  'role-owned': true,
  'role-implicit': true,
  'role-inactive': true,
  'role-agent': true,
  'policy-use-changed': true,
  'actor-generation-stale': true,
  'membership-limit': true,
  'relation-conflict': true,
  'operation-missing': true,
  'operation-conflict': true,
  'operation-busy': true,
  'operation-failed': true,
  'receipt-conflict': true,
  'audit-conflict': true,
  'bundle-damaged': true,
  'page-permission-model-required': true,
  'page-path-conflict': true,
  'creation-scope-changed': true,
  'creation-seed-conflict': true,
  'revision-stage-conflict': true,
  'policy-snapshot-conflict': true,
  'page-history-incomplete': true,
  'page-access-mismatch': true,
  'target-operation-busy': true,
  'storage-error': true,
  interrupted: true,
  'claim-held': true,
  'claim-abandoned': true,
  'claim-unknown': true,
  'claim-lost': true,
  'run-missing': true,
  'run-invalid': true,
  'different-plan': true,
  'other-run-unfinished': true,
  'different-build': true,
  'source-already-used': true,
  'target-unusable': true,
  'input-invalid': true,
  'not-written': true,
  'already-written': true,
  'restore-required': true,
  'read-back-failed': true,
};
/** The codes only the finishing of a written run records. */
const FINISH_CODES: Readonly<Record<ImportCheckCode | 'backlink-failed' | 'access-mismatch' | 'plan-unaccounted' | 'finish-incomplete', true>> = {
  'link-target-missing': true,
  'backlink-mismatch': true,
  'blob-mismatch': true,
  'list-mismatch': true,
  'search-mismatch': true,
  'search-failed': true,
  'search-unavailable': true,
  'check-unavailable': true,
  'backlink-failed': true,
  'access-mismatch': true,
  'plan-unaccounted': true,
  'finish-incomplete': true,
};
export const IMPORT_RUN_STOP_CODES: ReadonlySet<string> = new Set([...Object.keys(RUN_CODES), ...Object.keys(FINISH_CODES)]);

type RunMode = 'apply' | 'verify';
type ApplyResult = ImportRunResult & { handoff?: ImportFinishHandoff };

/** The code of a failure that was thrown rather than answered by a step. */
function codeOfThrown(err: unknown, stopSignal?: AbortSignal): ImportRunCode {
  if (stopSignal?.aborted && err === stopSignal.reason) return 'interrupted';
  if (err instanceof ImportRunRepositoryError) return codeOfFailure(err);
  if (err instanceof ImportPlanError) {
    if (err.code === 'import.bound.exceeded') return 'input-invalid';
    if (err.code === 'target-not-ready' && err.reason === 'migration') return 'target-unusable';
    if (err.code === 'target-not-ready' && err.reason === 'pending') return 'target-operation-busy';
  }
  // A claim that could not be read; the claim is read again before anything is recorded.
  if (err instanceof ImportAuthorityError) return 'authority-invalid';
  return 'storage-error';
}

/** A stored run that this plan's runner cannot have written is not read as one. */
const isRowOfPlan = (row: ImportRunRecord, plan: Readonly<ImportPlan>): boolean =>
  row.summary.totalSteps === plan.steps.length &&
  (row.lastStop === null || (IMPORT_RUN_STOP_CODES.has(row.lastStop.code) && (row.lastStop.stepIndex === null || row.lastStop.stepIndex < plan.steps.length)));

const sameIdentity = (row: ImportRunRecord, identity: ImportRunIdentity): boolean =>
  row.sourceIdentityDigest === identity.sourceIdentityDigest && row.bundleDigest === identity.bundleDigest && isDeepStrictEqual(row.summary, identity.summary);

const MUTATING_KINDS: ReadonlySet<StepKind> = new Set(['person.create', 'role.create', 'attachment.store', 'page.create', 'revision.append']);

function mutatingSteps(plan: Readonly<ImportPlan>): (index: number) => boolean {
  const adds = new Set(plan.memberships.filter((entry) => entry.step.disposition === 'add').map((entry) => entry.ref));
  return (index) => {
    const step = plan.steps[index];
    return MUTATING_KINDS.has(step.kind) || (step.kind === 'membership.add' && adds.has(step.ref));
  };
}

type Run = Readonly<{
  mode: RunMode;
  input: ImportRunInput;
  ctx: ImportRunContext;
  validated: ValidatedImportInput;
}>;

function resultReport(
  run: Pick<Run, 'input'> & { plan: Readonly<ImportPlan> },
  row: ImportRunRecord | null,
  code: ImportRunCode | null,
  stepIndex: number | null,
): ImportRunReport {
  const { plan, input } = run;
  return buildImportRunReport(row, {
    runId: plan.runId,
    code,
    currentStop: code === null ? null : { stepIndex, code },
    claimState: row?.claim ? probeImportClaim(row.claim) : null,
    bound: row ? buildImportRunBound(plan, input.planDigest, row, stepIndex ?? row.lastStop?.stepIndex ?? null) : undefined,
  });
}

/** Nothing is known of the row, so nothing about it is claimed. */
const unknownReport = (runId: ImportRunId | null, code: ImportRunCode, stepIndex: number | null): ImportRunReport => ({
  ...unreadableReport(runId, code),
  currentStop: { stepIndex, code },
});

async function validateRunInput(
  input: ImportRunInput,
  ctx: ImportRunContext,
): Promise<Readonly<{ validated: ValidatedImportInput } | { code: ImportRunCode }>> {
  const { stopSignal } = input;
  try {
    return { validated: await validateAcceptedImportInput(input, ctx.providers) };
  } catch (err) {
    if (stopSignal?.aborted && err === stopSignal.reason) return { code: 'interrupted' };
    return { code: err instanceof ImportPlanError ? 'input-invalid' : 'storage-error' };
  }
}

async function runAcceptedImport(mode: RunMode, input: ImportRunInput, ctx: ImportRunContext): Promise<ApplyResult> {
  const { stopSignal, planDigest } = input;
  if (ctx.stoppedWritersConfirmed !== true) return stopped('input-invalid', unknownReport(null, 'input-invalid', null));

  const read = await validateRunInput(input, ctx);
  if ('code' in read) return stopped(read.code, unknownReport(null, read.code, null));
  const { validated } = read;
  const { plan } = validated;
  const identity = importRunIdentityOf(plan, planDigest, ctx.buildVersion);
  const run: Run = { mode, input, ctx, validated };
  const refuse = (code: ImportRunCode, row: ImportRunRecord | null) => stopped(code, resultReport({ input, plan }, row, code, null));

  try {
    await ctx.assertRunIndexes();
    const row = await ctx.runs.read(plan.runId);
    if (plan.target.buildVersion !== ctx.buildVersion) return refuse('different-build', row);
    const ofPlan = row !== null && row.planDigest === planDigest;
    if (ofPlan && !isRowOfPlan(row, plan)) return refuse('run-invalid', row);
    if (mode === 'apply' && ofPlan && row.buildVersion === ctx.buildVersion && (row.state === 'written' || row.state === 'complete')) {
      if (!sameIdentity(row, identity)) return refuse('run-invalid', row);
      const handoff = issueHandoff({ planDigest, ctx }, { input: validated, verified: false });
      return { ...refuse('already-written', row), handoff };
    }
    if (mode === 'verify' && !row) return refuse('run-missing', null);
    if (mode === 'apply' && plan.attachments.length > 0 && !ctx.storageRegistered) return refuse('target-unusable', row);
    const fixed = await checkImportFixedTarget(plan, ctx.target);
    if (fixed.kind === 'refused') return refuse(fixed.code, row);
  } catch (err) {
    const code = codeOfThrown(err, stopSignal);
    return stopped(code, unknownReport(plan.runId, code, null));
  }

  const claim = await acquireImportRunClaim(identity, { runs: ctx.runs });
  if (claim.kind === 'stopped') {
    // Without a row the claim could not be read or was lost: a run that has written must not be reported as absent.
    return claim.holder ? refuse(claim.code, claim.holder) : stopped(claim.code, unknownReport(plan.runId, claim.code, null));
  }
  return runClaimed(run, claim.row, claim.token);
}

type Claimed = Run & Readonly<{ row: ImportRunRecord; token: string }>;

/** Records where a claimed run stopped and gives the claim up, unless the claim cannot be shown to be still held. */
async function stopClaimed(claimed: Claimed, code: ImportRunCode, stepIndex: number | null): Promise<ApplyResult> {
  const { ctx, input, token, validated, mode } = claimed;
  const { plan } = validated;
  const unknown = (failure: ImportRunCode) => stopped(failure, unknownReport(plan.runId, failure, stepIndex));
  let row: ImportRunRecord;
  try {
    row = await ctx.runs.assertClaim(plan.runId, input.planDigest, token);
  } catch (err) {
    return unknown(codeOfThrown(err));
  }
  // The leaves answer every failed read of the claim as `authority-invalid`; the claim is held, so the store failed.
  const recorded = code === 'authority-invalid' ? 'storage-error' : code;
  const stop = mode === 'verify' ? ('keep' as const) : { stepIndex, code: recorded };
  try {
    if ((await ctx.runs.release(plan.runId, token, row.completedSteps, stop)) === 'mismatch') return unknown('claim-lost');
  } catch (err) {
    return unknown(codeOfThrown(err));
  }
  const released = { ...row, claim: null, lastStop: stop === 'keep' ? row.lastStop : stop };
  return stopped(recorded, resultReport({ input, plan }, released, recorded, stepIndex));
}

const claimLost = (claimed: Claimed, stepIndex: number | null): ApplyResult =>
  stopped('claim-lost', unknownReport(claimed.validated.plan.runId, 'claim-lost', stepIndex));

/** Releases a claim that found nothing to write or to stop on. */
async function releaseKeeping(claimed: Claimed, row: ImportRunRecord): Promise<boolean> {
  return (await claimed.ctx.runs.release(row.runId, claimed.token, row.completedSteps, 'keep')) === 'ok';
}

async function runClaimed(run: Run, row: ImportRunRecord, token: string): Promise<ApplyResult> {
  const { mode, input, ctx, validated } = run;
  const { plan, bundle } = validated;
  const { stopSignal, planDigest } = input;
  const claimed: Claimed = { ...run, row, token };
  const assertClaim = async () => {
    const current = await ctx.runs.assertClaim(plan.runId, planDigest, token);
    return { completedSteps: current.completedSteps, verifyOnly: mode === 'verify' };
  };
  const progress: { stepIndex: number | null } = { stepIndex: row.completedSteps < plan.steps.length ? row.completedSteps : null };
  const authorities: ImportAuthority[] = [];
  const open = (authorityInput: CoreImportSessionInput) => {
    const authority = openImportAuthority(authorityInput);
    authorities.push(authority);
    return authority;
  };

  try {
    // The bundle's own I/O is not linked to the stop signal: a write in flight is read back before the run stops.
    const { signal: _signal, ...unlinked } = bundle;
    const session = await ctx.openSession(plan, unlinked, assertClaim, stopSignal);
    const authority = open(session.authorityInput);
    if (mode === 'apply') return await applyClaimed(claimed, session, authority, progress);

    const viewAuthority = () =>
      open({
        ...session.authorityInput,
        assertClaim: async () => {
          const current = await assertClaim();
          return { completedSteps: current.completedSteps + 1, verifyOnly: true };
        },
      });
    return await verifyClaimed(claimed, session, authority, viewAuthority);
  } catch (err) {
    const code = codeOfThrown(err, stopSignal);
    // A run row that could not be written may or may not have moved: nothing more is written to it.
    if (err instanceof ImportRunRepositoryError) return stopped(code, unknownReport(plan.runId, code, progress.stepIndex));
    const wholeTarget = code === 'target-unusable' || code === 'target-operation-busy';
    return stopClaimed(claimed, code, wholeTarget ? null : progress.stepIndex);
  } finally {
    for (const authority of authorities) closeImportAuthority(authority);
  }
}

async function applyClaimed(
  claimed: Claimed,
  session: ImportRunSession,
  authority: ImportAuthority,
  progress: { stepIndex: number | null },
): Promise<ApplyResult> {
  const { input, ctx, validated, token } = claimed;
  const { plan } = validated;
  const { stopSignal, planDigest, bundleDir } = input;
  const row = claimed.row;
  const handoffOf = (verified: boolean) => issueHandoff({ planDigest, ctx }, { input: validated, verified });

  if (row.state === 'written' || row.state === 'complete') {
    if (!(await releaseKeeping(claimed, row))) return claimLost(claimed, null);
    const report = resultReport({ input, plan }, { ...row, claim: null }, 'already-written', null);
    return { ...stopped('already-written', report), handoff: handoffOf(false) };
  }

  await session.target.assertNoPendingImportMigration();
  if (row.state === 'unstarted') {
    const recheck = await recheckImportPlan({
      bundleDir,
      plan,
      expectedDigest: planDigest,
      target: session.target,
      providers: ctx.providers,
      validatedInput: validated,
    });
    if (recheck.kind === 'changed') return stopClaimed(claimed, 'target-changed', null);
  } else {
    const checked = await checkImportResumeTarget(session, authority, row.completedSteps, session.target);
    if (checked.kind === 'refused') return stopClaimed(claimed, checked.code, checked.stepIndex);
  }

  const total = plan.steps.length;
  const mutates = mutatingSteps(plan);
  const writes = plan.steps.some((_step, index) => mutates(index));
  let state = row.state;
  for (let index = row.completedSteps; index < total; index++) {
    progress.stepIndex = index;
    stopSignal?.throwIfAborted();
    if (state === 'unstarted' && mutates(index)) {
      // Before the first write: from here on the run may have left something behind.
      if ((await ctx.runs.markWriting(plan.runId, token, index)) === 'mismatch') return claimLost(claimed, index);
      state = 'writing';
    }
    const result = await dispatchImportStep(index, 'apply', authority, session);
    if (result.kind === 'conflict' || result.kind === 'recovery-required') return stopClaimed(claimed, result.code, result.stopIndex ?? null);
    const moved =
      index < total - 1
        ? await ctx.runs.advance(plan.runId, token, index, total)
        : await ctx.runs.finish(plan.runId, token, index, total, writes ? 'writing' : 'unstarted');
    if (moved === 'mismatch') return claimLost(claimed, index);
  }

  const written: ImportRunRecord = { ...row, state: 'written', completedSteps: total, claim: null, lastStop: null };
  return { kind: 'written', report: resultReport({ input, plan }, written, null, null), handoff: handoffOf(true) };
}

async function verifyClaimed(
  claimed: Claimed,
  session: ImportRunSession,
  authority: ImportAuthority,
  viewAuthority: () => ImportAuthority,
): Promise<ApplyResult> {
  const { input, validated, row } = claimed;
  const { plan } = validated;
  const written = row.state === 'written' || row.state === 'complete';

  await session.target.assertNoPendingImportMigration();
  let result: RunStepResult;
  if (written) result = await verifyWrittenImport(session, authority);
  else {
    input.stopSignal?.throwIfAborted();
    const checked = await checkImportResumeTarget(session, authority, row.completedSteps, session.target);
    if (checked.kind === 'refused') return stopClaimed(claimed, checked.code, checked.stepIndex);
    result = await verifyUnfinishedImport(session, authority, row.completedSteps, viewAuthority);
  }
  if (result.kind === 'conflict' || result.kind === 'recovery-required') return stopClaimed(claimed, result.code, result.stopIndex ?? null);
  if (!written) return stopClaimed(claimed, 'not-written', null);
  if (!(await releaseKeeping(claimed, row))) return claimLost(claimed, null);
  return { kind: 'verified', report: resultReport({ input, plan }, { ...row, claim: null }, null, null) };
}

export const applyImport = (input: ImportRunInput, ctx: ImportRunContext): Promise<ImportRunResult & { handoff?: ImportFinishHandoff }> =>
  runAcceptedImport('apply', input, ctx);

export const verifyImport = (input: ImportRunInput, ctx: ImportRunContext): Promise<ImportRunResult> => runAcceptedImport('verify', input, ctx);

// ---------------------------------------------------------------------------------------------
// Finishing a written run
// ---------------------------------------------------------------------------------------------

export type ImportFinishResult =
  | { kind: 'complete' | 'already-complete'; report: ImportFinishReport }
  | { kind: 'stopped'; code: ImportFinishCode; report: ImportFinishReport };

type FinishMode = 'finish' | 'verify-finished';

type Finishing = Readonly<{
  mode: FinishMode;
  input: ImportRunInput;
  ctx: ImportRunContext;
  validated: ValidatedImportInput;
  verified: boolean;
  token: string;
  row: ImportRunRecord;
}>;

const isRunCode = (code: ImportFinishCode): code is ImportRunCode => Object.hasOwn(RUN_CODES, code);

type ReportContext = Pick<Finishing, 'input' | 'ctx'> & { validated: ValidatedImportInput | null };

function finishReport(
  { input, ctx, validated }: ReportContext,
  code: ImportFinishReport['code'],
  run: ImportRunReport,
  outcome: Pick<ImportFinishOutcome, 'checks' | 'sample'> | null,
  claimed: boolean,
): ImportFinishReport {
  return buildImportFinishReport({
    plan: validated?.plan ?? null,
    planDigest: validated ? input.planDigest : null,
    manifest: validated?.bundle.manifest ?? null,
    buildVersion: ctx.buildVersion,
    code,
    run,
    checks: outcome?.checks ?? [],
    sample: outcome?.sample ?? null,
    claimed,
  });
}

const finishStopped = (code: ImportFinishCode, report: ImportFinishReport): ImportFinishResult => ({ kind: 'stopped', code, report });

/** The report of the run as it is in `row`, with a code of the run's own vocabulary only. */
function finishRunReport(
  input: ImportRunInput,
  plan: Readonly<ImportPlan>,
  row: ImportRunRecord | null,
  code: ImportFinishCode | null,
  stepIndex: number | null,
): ImportRunReport {
  return buildImportRunReport(row, {
    runId: plan.runId,
    code: code !== null && isRunCode(code) ? code : null,
    currentStop: code === null ? null : { stepIndex, code },
    claimState: row?.claim ? probeImportClaim(row.claim) : null,
    bound: row ? buildImportRunBound(plan, input.planDigest, row, stepIndex ?? row.lastStop?.stepIndex ?? null) : undefined,
  });
}

/** Nothing is known of the row; the checks made before the failure are still shown. */
function finishUnknown(
  run: ReportContext & { validated: ValidatedImportInput },
  code: ImportRunCode,
  outcome: Pick<ImportFinishOutcome, 'checks' | 'sample'> | null,
  stepIndex: number | null = null,
): ImportFinishResult {
  return finishStopped(code, finishReport(run, code, unknownReport(run.validated.plan.runId, code, stepIndex), outcome, outcome !== null));
}

const alreadyComplete = (run: ReportContext & { validated: ValidatedImportInput }, row: ImportRunRecord): ImportFinishResult => ({
  kind: 'already-complete',
  report: finishReport(run, 'already-complete', finishRunReport(run.input, run.validated.plan, row, null, null), null, false),
});

async function runFinishing(mode: FinishMode, input: ImportRunInput, ctx: ImportRunContext, handoff?: ImportFinishHandoff): Promise<ImportFinishResult> {
  const { stopSignal, planDigest } = input;
  const unread: ReportContext = { input, ctx, validated: null };
  const beforeInput = (code: ImportRunCode) => finishStopped(code, finishReport(unread, code, unknownReport(null, code, null), null, false));
  if (ctx.stoppedWritersConfirmed !== true) return beforeInput('input-invalid');

  const content = handoff ? takeImportFinishHandoff(handoff, { planDigest, ctx }) : null;
  let validated: ValidatedImportInput;
  let verified = false;
  if (content) ({ input: validated, verified } = content);
  else {
    const read = await validateRunInput(input, ctx);
    if ('code' in read) return beforeInput(read.code);
    validated = read.validated;
  }
  const { plan } = validated;
  const identity = importRunIdentityOf(plan, planDigest, ctx.buildVersion);
  const about = { input, ctx, validated };
  const refuse = (code: ImportRunCode, row: ImportRunRecord | null) =>
    finishStopped(code, finishReport(about, code, finishRunReport(input, plan, row, code, null), null, false));

  try {
    await ctx.assertRunIndexes();
    const row = await ctx.runs.read(plan.runId);
    if (plan.target.buildVersion !== ctx.buildVersion) return refuse('different-build', row);
    if (row === null) return refuse('run-missing', null);
    if (row.planDigest !== planDigest) return refuse('different-plan', row);
    if (row.buildVersion !== ctx.buildVersion) return refuse('different-build', row);
    if (!sameIdentity(row, identity) || !isRowOfPlan(row, plan)) return refuse('run-invalid', row);
    if (mode === 'finish' && row.state === 'complete') return alreadyComplete(about, row);
    if (row.state === 'unstarted' || row.state === 'writing') return refuse('not-written', row);
    if (plan.attachments.length > 0 && !ctx.storageRegistered) return refuse('target-unusable', row);
    const fixed = await checkImportFixedTarget(plan, ctx.target);
    if (fixed.kind === 'refused') return refuse(fixed.code, row);
  } catch (err) {
    return finishUnknown(about, codeOfThrown(err, stopSignal), null);
  }

  const claim = await acquireImportRunClaim(identity, { runs: ctx.runs });
  if (claim.kind === 'stopped') {
    return claim.holder ? refuse(claim.code, claim.holder) : finishUnknown(about, claim.code, null);
  }
  const finishing: Finishing = { mode, input, ctx, validated, verified, token: claim.token, row: claim.row };
  if (mode === 'finish' && claim.row.state === 'complete') {
    try {
      if (!(await releaseFinishing(finishing))) return finishUnknown(about, 'claim-lost', null);
    } catch (err) {
      return finishUnknown(about, codeOfThrown(err), null);
    }
    return alreadyComplete(about, { ...claim.row, claim: null });
  }
  return runFinishClaimed(finishing);
}

/** Releases a claim of the finishing without touching what the row records. */
async function releaseFinishing({ ctx, row, token }: Finishing): Promise<boolean> {
  return (await ctx.runs.release(row.runId, token, row.completedSteps, 'keep')) === 'ok';
}

async function runFinishClaimed(finishing: Finishing): Promise<ImportFinishResult> {
  const { mode, input, ctx, validated, verified, row, token } = finishing;
  const { plan, bundle } = validated;
  const { stopSignal, planDigest } = input;
  const assertClaim = async () => {
    const current = await ctx.runs.assertClaim(plan.runId, planDigest, token);
    return { completedSteps: current.completedSteps, verifyOnly: true };
  };
  let authority: ImportAuthority | null = null;

  try {
    const { signal: _signal, ...unlinked } = bundle;
    const session = await ctx.openSession(plan, unlinked, assertClaim, stopSignal);
    authority = openImportAuthority(session.authorityInput);
    const outcome = await runImportFinish({ mode, validated, verified, session, authority, ctx, row });
    return await settleFinishing(finishing, outcome);
  } catch (err) {
    const staged = err instanceof ImportFinishStageError ? err : null;
    const reason = staged ? staged.reason : err;
    const code = codeOfThrown(reason, stopSignal);
    // A run row that could not be written may or may not have moved: nothing more is written to it.
    if (reason instanceof ImportRunRepositoryError) return finishUnknown(finishing, code, { checks: [], sample: null });
    return stopFinishing(finishing, { code, stage: staged?.stage ?? null, stepIndex: null, checks: [], sample: null });
  } finally {
    if (authority) closeImportAuthority(authority);
  }
}

type StoppedFinish = Pick<ImportFinishOutcome, 'stage' | 'stepIndex' | 'checks' | 'sample'> & { code: ImportFinishCode };

/** Records where the finishing stopped and gives the claim up, unless the claim cannot be shown to be still held. */
async function stopFinishing(finishing: Finishing, outcome: StoppedFinish): Promise<ImportFinishResult> {
  const { mode, input, ctx, validated, token } = finishing;
  const { plan } = validated;
  const { code, stage, stepIndex } = outcome;
  const unknown = (failure: ImportRunCode) => finishUnknown(finishing, failure, outcome, stepIndex);
  if (code === 'claim-lost') return unknown('claim-lost');
  const recorded = code === 'authority-invalid' ? 'storage-error' : code;
  const stop = mode === 'verify-finished' ? ('keep' as const) : { stepIndex: null, code: recorded, ...(stage !== null && { stage }) };
  let row: ImportRunRecord;
  try {
    row = await ctx.runs.assertClaim(plan.runId, input.planDigest, token);
    if ((await ctx.runs.release(plan.runId, token, row.completedSteps, stop)) === 'mismatch') return unknown('claim-lost');
  } catch (err) {
    return unknown(codeOfThrown(err));
  }
  const released = { ...row, claim: null, lastStop: stop === 'keep' ? row.lastStop : stop };
  const run = finishRunReport(input, plan, released, recorded, stepIndex);
  return finishStopped(recorded, finishReport(finishing, recorded, run, outcome, true));
}

async function settleFinishing(finishing: Finishing, outcome: ImportFinishOutcome): Promise<ImportFinishResult> {
  const { mode, input, ctx, validated, token } = finishing;
  const { plan } = validated;
  if (outcome.code !== null) return stopFinishing(finishing, { ...outcome, code: outcome.code });

  const row = await ctx.runs.assertClaim(plan.runId, input.planDigest, token);
  if (mode === 'verify-finished') {
    // Passing checks do not complete a run: only `finish` records it.
    if (row.state !== 'complete') return stopFinishing(finishing, { ...outcome, code: 'finish-incomplete', stage: 'final-check' });
    if (!(await releaseFinishing({ ...finishing, row }))) return finishUnknown(finishing, 'claim-lost', outcome);
    return completeResult(finishing, { ...row, claim: null }, outcome);
  }
  const written = await ctx.runs.completeImportRun(plan.runId, input.planDigest, token, row.completedSteps, outcome.progress);
  if (written === 'mismatch') return finishUnknown(finishing, 'claim-lost', outcome);
  const completed: ImportRunRecord = {
    ...row,
    state: 'complete',
    claim: null,
    lastStop: null,
    finishProgress: { ...outcome.progress, finalCheck: 'done' },
  };
  return completeResult(finishing, completed, outcome);
}

function completeResult(finishing: Finishing, row: ImportRunRecord, outcome: ImportFinishOutcome): ImportFinishResult {
  const run = finishRunReport(finishing.input, finishing.validated.plan, row, null, null);
  return { kind: 'complete', report: finishReport(finishing, 'complete', run, outcome, true) };
}

export const finishImport = (input: ImportRunInput, ctx: ImportRunContext, handoff?: ImportFinishHandoff): Promise<ImportFinishResult> =>
  runFinishing('finish', input, ctx, handoff);

export const verifyFinishedImport = (input: ImportRunInput, ctx: ImportRunContext): Promise<ImportFinishResult> => runFinishing('verify-finished', input, ctx);

/**
 * The finishing of a written run, under a claim: the backlinks and the search index are rebuilt, then what was stored
 * is checked the way its readers reach it. The claim, the row's completion and its release are `maintenance.ts`'s.
 */
import { UserPublicStatus } from '@crowi/api-contract';
import { type ImportFinishProgress, type ImportFinishStage, type ImportRunRecord, ImportRunRepositoryError } from 'src/repository/import-run-repository';
import type { BacklinkRebuildOptions, BacklinkRebuildSummary } from 'src/util/rebuild-backlink';
import type { ImportAuthority } from './authority';
import type {
  CheckFailed,
  CurrentImportPageEvidence,
  FinishCheckResult,
  ImportCheckCode,
  ImportReadChecks,
  ImportSearchSelection,
} from './import-finish-checks';
import { selectImportSearchSample } from './import-finish-checks';
import { createImportAccessProjection, projectPageAccessCoverage } from './import-run-projection';
import { checkImportResumeTarget, createImportWorkingCharge, type ImportRunSession, projectImportSteps, verifyWrittenImport } from './import-run-steps';
import type { ImportRunCode, ImportRunContext } from './maintenance';
import { compareUtf8 } from './plan-allocation';
import type { ImportPlan, PagePlan, PlanRef, TargetId } from './plan-types';
import type { ValidatedImportInput } from './target-plan';

export type ImportFinishCode = ImportRunCode | ImportCheckCode | 'backlink-failed' | 'access-mismatch' | 'plan-unaccounted' | 'finish-incomplete';

export type ImportFinishChecks = ImportReadChecks & { rebuildBacklinks(options: BacklinkRebuildOptions): Promise<BacklinkRebuildSummary> };

export type ImportFinishCheckId = 'V1' | 'V2' | 'V3' | 'V4' | 'V5' | 'V6';

export type ImportFinishCheck = Readonly<{
  id: ImportFinishCheckId;
  result: 'passed' | 'failed' | 'not-checked' | 'pending';
  count: number | null;
  reason: ImportFinishCode | 'search-disabled' | 'no-pages' | null;
  subjectId: TargetId | null;
}>;

export type FinishCheckSample = NonNullable<Extract<FinishCheckResult, { kind: 'ok' | 'not-checked' }>['sample']>;

export type ImportFinishOutcome = Readonly<{
  code: ImportFinishCode | null;
  stage: ImportFinishStage | null;
  stepIndex: number | null;
  progress: ImportFinishProgress;
  checks: readonly ImportFinishCheck[];
  sample: FinishCheckSample | null;
}>;

/** A failure that is neither a check result nor the run store's, with the stage it happened in. */
export class ImportFinishStageError extends Error {
  constructor(
    readonly reason: unknown,
    readonly stage: ImportFinishStage | null,
  ) {
    super('import finishing failed');
    this.name = 'ImportFinishStageError';
  }
}

const PENDING: ImportFinishProgress = { backlink: 'pending', search: 'pending', finalCheck: 'pending' };

const CHECK_IDS: readonly ImportFinishCheckId[] = ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'];

type CheckFailure = Readonly<{ code: ImportFinishCode; stepIndex: number | null; subjectId: TargetId | null }>;

type CheckReport = Readonly<{ checks: ImportFinishCheck[]; failure: CheckFailure | null; sample: FinishCheckSample | null }>;

type ActorEntry = Readonly<{ userId: TargetId; active: boolean; key: string }>;

/**
 * Whose list is read: the first of every group of active people who expect the same pages (an empty set is a group like
 * any other), and then one inactive person for all of them, whose list has another scope.
 */
export function listCheckActors(actors: readonly ActorEntry[]): TargetId[] {
  const sorted = [...actors].sort((a, b) => compareUtf8(a.userId, b.userId));
  const groups = new Set<string>();
  const chosen: TargetId[] = [];
  for (const { userId, active, key } of sorted) {
    if (!active || groups.has(key)) continue;
    groups.add(key);
    chosen.push(userId);
  }
  const inactive = sorted.find((actor) => !actor.active);
  return inactive ? [...chosen, inactive.userId] : chosen;
}

type ReadersOfPages = Readonly<{
  actors: ActorEntry[];
  activeIds: ReadonlySet<TargetId>;
  /** The pages an active person can read, as a bit per page in the order of the plan. */
  bitsOf(userId: TargetId): Uint8Array | undefined;
}>;

const hasBit = (bits: Uint8Array, index: number): boolean => (bits[index >> 3] & (1 << (index & 7))) !== 0;

/** Who the plan expects to read what. People with the same expectation share one set of bits. */
function readersOfPages(plan: Readonly<ImportPlan>, charge: (bytes: number) => void, stopSignal?: AbortSignal): ReadersOfPages {
  const projection = createImportAccessProjection(plan, projectImportSteps(plan, charge));
  const isActive = (status: number) => status === UserPublicStatus.ACTIVE;
  const activeIds = new Set([...projection.actors].flatMap(([userId, actor]) => (isActive(actor.status) ? [userId] : [])));
  const pageBytes = Math.ceil(plan.pages.length / 8);
  charge(activeIds.size * pageBytes);
  const bits = new Map<TargetId, Uint8Array>([...activeIds].map((userId) => [userId, new Uint8Array(pageBytes)]));
  plan.pages.forEach((page, index) => {
    stopSignal?.throwIfAborted();
    const coverage = projectPageAccessCoverage(projection, page.pageId);
    const levels = new Map(coverage.principals.map((principal) => [principal.userId, principal.expectedLevel]));
    for (const [userId, readable] of bits) {
      if ((levels.get(userId) ?? coverage.everyoneLevel) !== 'none') readable[index >> 3] |= 1 << (index & 7);
    }
  });
  const shared = new Map<string, Uint8Array>();
  const keys = new Map<TargetId, string>();
  for (const [userId, readable] of bits) {
    const key = Buffer.from(readable).toString('base64');
    keys.set(userId, key);
    const known = shared.get(key);
    if (known) bits.set(userId, known);
    else {
      charge(key.length * 2);
      shared.set(key, readable);
    }
  }
  const actors = [...projection.actors.keys()].map((userId) => ({ userId, active: activeIds.has(userId), key: keys.get(userId) ?? '' }));
  return { actors, activeIds, bitsOf: (userId) => bits.get(userId) };
}

/** The link and backlink check of every current page; a failed page is kept as the first of them in the plan's order. */
function currentPageChecks(plan: Readonly<ImportPlan>, finishChecks: ImportFinishChecks) {
  const order = new Map(plan.pages.map((page, index) => [page.pageId, index]));
  const checked = new Set<TargetId>();
  let failures = 0;
  let first: Readonly<{ order: number; failed: CheckFailed }> | null = null;
  return {
    async visit(evidence: CurrentImportPageEvidence): Promise<void> {
      const { pageId } = evidence.page;
      const current = await finishChecks.verifyCurrentPage(evidence);
      let failed: CheckFailed | null = current.kind === 'failed' ? current : null;
      if (current.kind === 'ok') {
        const rows = await finishChecks.verifyBacklinkRows(pageId, evidence.currentRevisionId, current.backlinkTargets);
        if (rows.kind === 'failed') failed = rows;
      }
      checked.add(pageId);
      if (!failed) return;
      failures++;
      const at = order.get(pageId) as number;
      if (!first || at < first.order) first = { order: at, failed };
    },
    result(): Readonly<{ count: number; failed: CheckFailed | null }> {
      if (checked.size < plan.pages.length) return { count: failures, failed: { kind: 'failed', code: 'check-unavailable', subjectId: null } };
      return first ? { count: failures, failed: first.failed } : { count: checked.size, failed: null };
    },
  };
}

/** The evidence of every current page, read back from what was prepared; the stored rows were proven equal to it. */
async function visitPreparedPages(
  plan: Readonly<ImportPlan>,
  session: ImportRunSession,
  visit: (evidence: CurrentImportPageEvidence) => Promise<void>,
): Promise<void> {
  const refs = new Map<TargetId, PlanRef>(plan.revisions.flatMap((revision) => (revision.selected ? [[revision.revisionId, revision.ref] as const] : [])));
  const contributions = new Map(plan.preparation.revisions.map((contribution) => [contribution.ref, contribution]));
  const read = async (page: PagePlan): Promise<CurrentImportPageEvidence | null> => {
    const ref = refs.get(page.currentRevisionId);
    const contribution = ref === undefined ? undefined : contributions.get(ref);
    if (ref === undefined || !contribution) return null;
    const prepared = await session.authorityInput.readPreparedRevision(ref);
    if (!prepared) return null;
    return {
      page,
      currentRevisionId: page.currentRevisionId,
      body: prepared.body,
      meta: prepared.meta,
      links: await session.authorityInput.readAcceptedLinks(ref),
      fragments: contribution.fragments,
    };
  };
  for (const page of plan.pages) {
    session.stopSignal?.throwIfAborted();
    // A page that cannot be read or checked is left out, which the caller counts.
    await read(page)
      .then((evidence) => evidence && visit(evidence))
      .catch(() => undefined);
  }
}

async function runFinalChecks(
  input: Readonly<{
    plan: Readonly<ImportPlan>;
    verified: boolean;
    session: ImportRunSession;
    authority: ImportAuthority;
    finishChecks: ImportFinishChecks;
    charge: (bytes: number) => void;
  }>,
): Promise<CheckReport> {
  const { plan, verified, session, authority, finishChecks, charge } = input;
  const { stopSignal } = session;
  const checks: ImportFinishCheck[] = [];
  let sample: FinishCheckSample | null = null;

  const record = (
    id: ImportFinishCheckId,
    result: ImportFinishCheck['result'],
    count: number | null,
    reason: ImportFinishCheck['reason'] = null,
    subjectId: TargetId | null = null,
  ) => checks.push({ id, result, count, reason, subjectId });
  const done = (failure: CheckFailure | null): CheckReport => ({
    checks: [...checks, ...CHECK_IDS.slice(checks.length).map((id) => ({ id, result: 'pending' as const, count: null, reason: null, subjectId: null }))],
    failure,
    sample,
  });
  const fail = (id: ImportFinishCheckId, count: number | null, code: ImportFinishCode, subjectId: TargetId | null, stepIndex: number | null = null) => {
    record(id, 'failed', count, code, subjectId);
    return done({ code, stepIndex, subjectId });
  };

  const links = currentPageChecks(plan, finishChecks);
  if (!verified) {
    const readBack = await verifyWrittenImport(session, authority, links.visit);
    if (readBack.kind === 'conflict' || readBack.kind === 'recovery-required') {
      const code = readBack.code === 'authority-invalid' ? 'storage-error' : readBack.code;
      return fail('V1', plan.steps.length, code, readBack.targetId, readBack.stopIndex ?? null);
    }
  }
  record('V1', 'passed', plan.steps.length);
  // Every record, decision and attachment is accounted for by the input check, and the planned pages by V1.
  record('V2', 'passed', plan.steps.length);

  if (verified) await visitPreparedPages(plan, session, links.visit);
  stopSignal?.throwIfAborted();
  const linked = links.result();
  if (linked.failed) return fail('V3', linked.count, linked.failed.code, linked.failed.subjectId);
  record('V3', 'passed', linked.count);

  for (const attachment of plan.attachments) {
    const blob = await finishChecks.verifyBlob(attachment);
    if (blob.kind === 'failed') return fail('V4', plan.attachments.length, blob.code, blob.subjectId);
  }
  record('V4', 'passed', plan.attachments.length);

  const readers = readersOfPages(plan, charge, stopSignal);
  if (readers.actors.length === 0 && plan.pages.length === 0) record('V5', 'not-checked', 0, 'no-pages');
  else {
    let calls = 0;
    for (const userId of listCheckActors(readers.actors)) {
      const bits = readers.bitsOf(userId);
      const expected = new Set(bits ? plan.pages.flatMap((page, index) => (hasBit(bits, index) ? [page.pageId] : [])) : []);
      const listed = await finishChecks.verifyList(userId, expected);
      calls++;
      if (listed.kind === 'failed') return fail('V5', calls, listed.code, listed.subjectId);
    }
    record('V5', 'passed', calls);
  }

  const inactive = new Set(plan.memberships.flatMap(({ step }) => (readers.activeIds.has(step.userId) ? [] : [step.userId])));
  const selection: ImportSearchSelection = selectImportSearchSample({
    pages: plan.pages.map((page, index) => ({
      pageId: page.pageId,
      path: page.path,
      // Only `has` is asked for, so the bits are not copied into a set per page.
      readerIds: {
        has: (userId: TargetId) => {
          const bits = readers.bitsOf(userId);
          return bits !== undefined && hasBit(bits, index);
        },
      },
    })),
    activeIds: readers.activeIds,
    inactiveIds: [...inactive].sort(compareUtf8),
  });
  const search = await finishChecks.verifySearch(selection);
  if (search.kind === 'failed') return fail('V6', 1, search.code, search.subjectId);
  if (search.kind === 'ok') {
    sample = search.sample ?? null;
    record('V6', 'passed', 1);
  } else record('V6', 'not-checked', 1, search.reason ?? null);
  return done(null);
}

/** The stage a failed check sends back to pending, so that the next finishing rebuilds what it found different. */
function stageToRedo(code: ImportFinishCode, progress: ImportFinishProgress): ImportFinishProgress | null {
  if (code === 'backlink-mismatch') return progress.backlink === 'pending' ? null : { ...progress, backlink: 'pending' };
  if (code !== 'search-failed' && code !== 'search-unavailable' && code !== 'search-mismatch') return null;
  return progress.search === 'pending' ? null : { ...progress, search: 'pending' };
}

export async function runImportFinish(
  run: Readonly<{
    mode: 'finish' | 'verify-finished';
    validated: ValidatedImportInput;
    /** The same process has just written and read back everything, so V1 is not repeated. */
    verified: boolean;
    session: ImportRunSession;
    authority: ImportAuthority;
    ctx: ImportRunContext;
    row: ImportRunRecord;
  }>,
): Promise<ImportFinishOutcome> {
  const { mode, validated, verified, session, authority, ctx, row } = run;
  const { plan } = validated;
  const { stopSignal } = session;
  const finishing = mode === 'finish';
  let progress = row.finishProgress ?? PENDING;
  let stage: ImportFinishStage | null = null;
  let checks: readonly ImportFinishCheck[] = [];
  let sample: FinishCheckSample | null = null;

  const outcome = (code: ImportFinishCode | null, stepIndex: number | null = null): ImportFinishOutcome => ({
    code,
    stage: code === null ? null : stage,
    stepIndex,
    progress,
    checks,
    sample,
  });
  const mark = async (next: ImportFinishProgress): Promise<boolean> => {
    const written = await ctx.runs.markFinishProgress(plan.runId, row.planDigest, row.claim?.token as string, row.completedSteps, progress, next);
    if (written === 'ok') progress = next;
    return written === 'ok';
  };

  try {
    const charge = createImportWorkingCharge();
    const finishChecks = ctx.openFinishChecks({ plan, stopSignal, charge });
    if (finishing) {
      stopSignal?.throwIfAborted();
      await session.target.assertNoPendingImportMigration();
      const resume = await checkImportResumeTarget(session, authority, plan.steps.length, session.target);
      if (resume.kind === 'refused') return outcome(resume.code, resume.stepIndex);

      if (progress.backlink === 'pending') {
        stage = 'backlink';
        stopSignal?.throwIfAborted();
        let summary: BacklinkRebuildSummary;
        try {
          summary = await finishChecks.rebuildBacklinks({ dryRun: false, shouldStop: () => !!stopSignal?.aborted });
        } catch {
          return outcome('backlink-failed');
        }
        if (summary.interrupted) return outcome('interrupted');
        if (!(await mark({ ...progress, backlink: 'done' }))) return outcome('claim-lost');
      }
      if (progress.search === 'pending') {
        stage = 'search';
        stopSignal?.throwIfAborted();
        const rebuilt = await finishChecks.rebuildSearch();
        if (rebuilt.kind === 'failed') return outcome(rebuilt.code);
        if (!(await mark({ ...progress, search: rebuilt.search }))) return outcome('claim-lost');
      }
    }

    stage = 'final-check';
    stopSignal?.throwIfAborted();
    const report = await runFinalChecks({ plan, verified, session, authority, finishChecks, charge });
    checks = report.checks;
    sample = report.sample;
    const { failure } = report;
    if (!failure) return outcome(null);
    const redo = finishing ? stageToRedo(failure.code, progress) : null;
    if (redo && !(await mark(redo))) return outcome('claim-lost');
    return outcome(failure.code, failure.stepIndex);
  } catch (err) {
    if (err instanceof ImportRunRepositoryError) throw err;
    if (stopSignal?.aborted && err === stopSignal.reason) return outcome('interrupted');
    throw new ImportFinishStageError(err, stage);
  }
}

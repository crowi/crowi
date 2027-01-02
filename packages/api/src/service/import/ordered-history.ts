import { isLowercaseObjectIdHex } from 'src/models/page-access-canonical';
import type { ImportHistoryObservation, ImportRevisionState } from 'src/repository/import-ordered-history-repository';
import type { PageCreationWriteOutcome } from 'src/repository/import-page-creation-repository';
import { createLogger } from 'src/util/logger';
import {
  assertImportStep,
  type ImportAuthority,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
  type PlannedStep,
  readImportStepContext,
} from './authority';
import type { PreparedImportedRevision } from './body-preparation';
import { checkPreparedImportedRevision, type ImportPageExpectedProgress, type PlannedPageCreation } from './page-publication';
import { type ImportStepCode, type ImportStepIdentity, type ImportStepMode, type ImportStepResult, judgeMappedPerson } from './people-roles';
import type { BodyContribution, SelectedRevisionPlan } from './plan-types';

/**
 * Appends one later selected version to an already published imported Page. The work is a fixed sequence of
 * single-document writes; where it stopped is read back from the rows, and the next run of the same plan finishes the
 * same version under the same id and history number. Nothing here overwrites a state the plan does not describe.
 */

export type PlannedRevisionAppend = ImportStepIdentity &
  Readonly<{
    kind: 'revision.append';
    pageId: string;
    creationId: string;
    revision: SelectedRevisionPlan;
    body: BodyContribution;
  }>;

/** The version of this Page a planned step writes; `null` for a step of anything else. */
export function plannedVersionOf(step: PlannedStep | null | undefined, pageId: string): SelectedRevisionPlan | null {
  if (step?.kind === 'page.create') return step.page.pageId === pageId ? step.seed : null;
  return step?.kind === 'revision.append' && step.pageId === pageId ? step.revision : null;
}

type Stop = { stop: 'conflict' | 'recovery-required'; code: ImportStepCode };
const conflict = (code: ImportStepCode): Stop => ({ stop: 'conflict', code });
const recovery = (code: ImportStepCode): Stop => ({ stop: 'recovery-required', code });

/** The plan, not the store, is wrong. */
class PlanValueError extends Error {}
function check(valid: boolean): asserts valid {
  if (!valid) throw new PlanValueError();
}

/** How often the same observed state may repeat before the run gives up on it. */
const MAX_SAME_STATE = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[\x20-\x7e]{1,256}$/;
const isIso = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

export type AppendRow = 'R-1' | 'R-2' | 'R-3' | 'R-4' | 'R-5' | 'R-6' | 'R-7';
export type RevisionAppendState = { state: AppendRow } | Stop;

type Observed = Extract<ImportHistoryObservation, { kind: 'observed' }>;
type Point = { revisionId: string; sequence: number };

/** The row of the table one version is in, between its predecessor and itself; `null` for anything no correct run leaves. */
function rowOf(observed: Pick<Observed, 'headIds' | 'outboxRevisionId'>, baseId: string, next: Point, target: ImportRevisionState): AppendRow | null {
  const { revisionId: pointer, sequence } = observed.headIds;
  const outbox = observed.outboxRevisionId;
  if (sequence === next.sequence - 1 && outbox === null) {
    if (pointer === baseId && target === 'absent') return 'R-1';
    if (pointer === baseId && target === 'staged-unassigned') return 'R-2';
    if (pointer === next.revisionId && target === 'staged-unassigned') return 'R-3';
    if (pointer === next.revisionId && target === 'committed-unassigned') return 'R-4';
    return null;
  }
  if (sequence !== next.sequence || pointer !== next.revisionId) return null;
  if (outbox === next.revisionId) {
    if (target === 'committed-unassigned') return 'R-5';
    return target === 'committed-sequenced' ? 'R-6' : null;
  }
  return outbox === null && target === 'committed-sequenced' ? 'R-7' : null;
}

const staged = (state: ImportRevisionState): boolean => state === 'staged-unassigned' || state === 'staged-sequenced';

/** The step the run is at (R-1 to R-8), the first matching row of the table. */
export function classifyRevisionAppendEvidence(step: PlannedRevisionAppend, evidence: ImportHistoryObservation): RevisionAppendState {
  if (evidence.kind !== 'observed') return evidence.kind === 'mismatch' ? conflict(evidence.code) : recovery(evidence.code);
  if (evidence.table !== 'current') return conflict('page-history-incomplete');
  const { revision } = step;
  const baseId = revision.parentRevisionId as string;
  if (evidence.previous === 'absent' || (evidence.target === 'absent' && evidence.headIds.revisionId === revision.revisionId)) {
    return conflict('target-missing');
  }
  const row = rowOf(evidence, baseId, revision, evidence.target);
  if (row === null || evidence.previous === 'committed-unassigned') return conflict('page-history-incomplete');
  return staged(evidence.previous) ? recovery('page-history-incomplete') : { state: row };
}

/** A step the run already counted done: `done`, or what stands in the way. Writes are never an answer here. */
export function classifyCompletedRevisionEvidence(
  step: PlannedRevisionAppend,
  evidence: ImportHistoryObservation,
  progress: ImportPageExpectedProgress,
): { state: 'done' } | Stop {
  if (evidence.kind !== 'observed') return evidence.kind === 'mismatch' ? conflict(evidence.code) : recovery(evidence.code);
  if (evidence.table !== 'completed') return conflict('page-history-incomplete');
  const { latestCompleted, nextInFlight } = progress;
  const pointer = evidence.headIds.revisionId;
  const inFlight = nextInFlight !== null && pointer === nextInFlight.revisionId;
  if (evidence.target === 'absent' || evidence.latestCompleted === 'absent' || (inFlight && evidence.nextInFlight === 'absent')) {
    return conflict('target-missing');
  }
  const unsequenced = (state: ImportRevisionState) => state === 'committed-unassigned' || state === 'staged-unassigned';
  if (step.revision.sequence > latestCompleted.sequence || unsequenced(evidence.target) || unsequenced(evidence.latestCompleted)) {
    return conflict('page-history-incomplete');
  }
  if (inFlight) {
    const state = evidence.nextInFlight;
    const row = state === null ? null : rowOf(evidence, latestCompleted.revisionId, nextInFlight, state);
    if (nextInFlight.sequence !== latestCompleted.sequence + 1 || row === null || row === 'R-1' || row === 'R-2') {
      return conflict('page-history-incomplete');
    }
  } else {
    if (pointer !== latestCompleted.revisionId) return conflict('target-changed');
    if (evidence.headIds.sequence !== latestCompleted.sequence || evidence.outboxRevisionId !== null) return conflict('page-history-incomplete');
  }
  // A completed version still staged is not released again.
  return staged(evidence.target) || staged(evidence.latestCompleted) ? recovery('page-history-incomplete') : { state: 'done' };
}

interface Run {
  context: ImportStepContext;
  info: ImportStepInfo;
  step: PlannedRevisionAppend;
  prepared: PreparedImportedRevision;
}

/** Checks the plan's own values of this step against its predecessor and Page declaration; answers the declaration. */
async function checkStep(info: ImportStepInfo, step: PlannedRevisionAppend): Promise<PlannedPageCreation> {
  const { revision, body } = step;
  const { session } = info;
  check(step.kind === 'revision.append' && Number.isSafeInteger(revision.sequence) && revision.sequence >= 2);
  for (const id of [step.pageId, step.creationId, revision.revisionId, revision.stageId, revision.authorId, revision.historyEntryId]) {
    check(isLowercaseObjectIdHex(id));
  }
  check(KEY.test(revision.revisionKey) && UUID.test(revision.historyOperationId) && revision.selected === true);
  check(isIso(revision.createdAt) && typeof revision.dateKnown === 'boolean' && body.ref === revision.ref);

  const declarationIndex = step.index - (revision.sequence - 1);
  check(declarationIndex >= 0);
  const declaration = await session.readAcceptedStep(declarationIndex);
  check(declaration !== null && declaration.kind === 'page.create' && declaration.runId === step.runId);
  const { page } = declaration as PlannedPageCreation;
  check(page.pageId === step.pageId && page.creationId === step.creationId && page.ref === revision.pageRef);

  const base = plannedVersionOf(await session.readAcceptedStep(step.index - 1), step.pageId);
  check(base !== null && base.sequence === revision.sequence - 1 && revision.parentRevisionId === base.revisionId);
  return declaration as PlannedPageCreation;
}

async function prepareRun(context: ImportStepContext, step: PlannedRevisionAppend): Promise<Run> {
  const info = readImportStepContext(context);
  const declaration = await checkStep(info, step);
  const { session } = info;
  const links = await session.readAcceptedLinks(step.revision.ref);
  const prepared = await session.readPreparedRevision(step.revision.ref);
  check(
    prepared !== null &&
      checkPreparedImportedRevision(
        prepared,
        { revision: step.revision, path: declaration.page.path, parentRevisionId: step.revision.parentRevisionId, sequence: step.revision.sequence },
        step.body,
        links,
      ),
  );
  return { context, info, step, prepared };
}

/** A version is only attributed to an account the plan named and that is still what the plan made of it. */
async function checkAuthor({ info, step }: Run): Promise<Stop | null> {
  const { session } = info;
  const person = await session.expectedPerson(step.revision.authorId);
  check(person !== null);
  const row = await session.repository.readPerson(step.revision.authorId);
  if (person.kind === 'person.map') return judgeMappedPerson(person.expected, row);
  // A person the plan creates is judged by the two values it fixed, on an account that still has a public profile.
  return row ? judgeMappedPerson({ ...row, username: person.username, name: person.name }, row) : conflict('target-missing');
}

type Judged = { state: AppendRow | 'done'; key: string } | Stop;

async function observe(run: Run): Promise<Judged> {
  const { context, info, step } = run;
  const evidence = await info.session.orderedHistoryRepository.readEvidence(context, step);
  const judged =
    step.index < info.completedSteps
      ? classifyCompletedRevisionEvidence(step, evidence, await info.session.readPageExpectedProgress(step.pageId, info.completedSteps))
      : classifyRevisionAppendEvidence(step, evidence);
  return 'stop' in judged ? judged : { state: judged.state, key: JSON.stringify(evidence) };
}

/** What a step that may not write reports at its own index before it is complete. */
const unfinished = (state: AppendRow): Stop => recovery(state === 'R-1' || state === 'R-2' ? 'operation-missing' : 'page-history-incomplete');

async function write(run: Run, state: AppendRow): Promise<PageCreationWriteOutcome> {
  const { context, info, step, prepared } = run;
  const repository = info.session.orderedHistoryRepository;
  if (state === 'R-1') {
    const refused = await checkAuthor(run);
    if (refused) return { kind: refused.stop, code: refused.code };
    return repository.stage(context, step, prepared);
  }
  if (state === 'R-2') return repository.movePointer(context, step);
  if (state === 'R-3') return repository.publishStage(context, step);
  if (state === 'R-4') return repository.allocateSequence(context, step);
  return repository.settleOutbox(context, step);
}

async function runAppend(run: Run): Promise<Stop | { wrote: boolean }> {
  let wrote = false;
  let attempted = false;
  let previous = '';
  let repeats = 0;
  /** What the last write answered; the rows decide, this only names the refusal when they did not move. */
  let answer: PageCreationWriteOutcome | null = null;
  for (;;) {
    const observed = await observe(run);
    if ('stop' in observed) return observed;
    const moved = observed.key !== previous;
    // A write whose answer was lost still counts once the rows show it.
    if (moved && attempted) wrote = true;
    if (observed.state === 'done' || observed.state === 'R-7') return { wrote };
    if (!run.info.writable) return unfinished(observed.state);

    if (moved) {
      previous = observed.key;
      repeats = 1;
    } else {
      if (answer?.kind === 'conflict') return conflict(answer.code);
      if (++repeats >= MAX_SAME_STATE) return recovery(answer && answer.kind !== 'ok' ? answer.code : 'storage-error');
    }

    attempted = true;
    try {
      answer = await write(run, observed.state);
    } catch (err) {
      // A lost claim is not read past, and a wrong plan is not retried.
      if (err instanceof ImportAuthorityError || err instanceof PlanValueError) throw err;
      answer = { kind: 'recovery-required', code: 'storage-error' };
    }
  }
}

const targetsOf = (step: PlannedRevisionAppend) => ({ targetId: step.revision.revisionId, operationId: step.revision.historyOperationId });

function outcomeOfError(err: unknown): Stop {
  if (err instanceof ImportAuthorityError) return conflict('authority-invalid');
  if (err instanceof PlanValueError) return conflict('plan-value-invalid');
  // The message, stack and values of a failure are never reported: they can quote the plan's pages and people.
  return recovery('storage-error');
}

function report(step: PlannedRevisionAppend, stop: Stop): Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }> {
  const target = targetsOf(step);
  createLogger('crowi:service:import').warn('import step stopped', { index: step.index, kind: step.kind, code: stop.code, ...target });
  return { kind: stop.stop, code: stop.code, ...target };
}

export async function executeRevisionAppendStep(step: PlannedRevisionAppend, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  let outcome: Stop | { wrote: boolean };
  try {
    const context = await assertImportStep(authority, step, mode);
    outcome = await runAppend(await prepareRun(context, step));
  } catch (err) {
    outcome = outcomeOfError(err);
  }
  if ('stop' in outcome) return report(step, outcome);
  return { kind: outcome.wrote ? 'applied' : 'already-applied', ...targetsOf(step) };
}

/** Whether a resume of the step the run is at may start from what the rows hold now. Writes nothing. */
export async function checkRevisionAppendResume(
  step: PlannedRevisionAppend,
  authority: ImportAuthority,
): Promise<{ kind: 'untouched' | 'resumable' | 'complete' } | Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }>> {
  try {
    const context = await assertImportStep(authority, step, 'verify');
    if (step.index !== readImportStepContext(context).completedSteps) return report(step, conflict('authority-invalid'));
    const observed = await observe(await prepareRun(context, step));
    if ('stop' in observed) return report(step, observed);
    if (observed.state === 'R-7') return { kind: 'complete' };
    return { kind: observed.state === 'R-1' ? 'untouched' : 'resumable' };
  } catch (err) {
    return report(step, outcomeOfError(err));
  }
}

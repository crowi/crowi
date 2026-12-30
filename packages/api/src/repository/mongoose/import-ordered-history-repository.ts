/**
 * The Mongo side of an imported Page's later versions: reads the rows of one append from the primary and judges each
 * value against the plan, and drives the append through the staging, protected pointer and history seams. The
 * judgement of the rows as a whole, and the order of the writes, belong to `service/import/ordered-history.ts`.
 */
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { parseCreationReceipt } from 'src/models/access-components';
import { canonicalJson } from 'src/models/authorization-model-support';
import { readRawPageRowForAuthorization } from 'src/models/page';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { readImportPointerGate } from 'src/models/pointer-operation-gate';
import type { RevisionDocument } from 'src/models/revision';
import type { ImportHistoryObservation, ImportOrderedHistoryRepository, ImportRevisionState } from 'src/repository/import-ordered-history-repository';
import type { PageCreationWriteOutcome } from 'src/repository/import-page-creation-repository';
import {
  assertImportStepClaim,
  assertWritableImportStep,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
} from 'src/service/import/authority';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import { type PlannedRevisionAppend, plannedVersionOf } from 'src/service/import/ordered-history';
import { finalPolicyIdOf, importCreationValuesOf, type PlannedPageCreation } from 'src/service/import/page-publication';
import type { ImportStepCode } from 'src/service/import/people-roles';
import type { SelectedRevisionPlan } from 'src/service/import/plan-types';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { receiptMatchesImport } from 'src/service/page-access/import-creation';
import {
  beginImportedRevisionWrite,
  buildContentCommandSet,
  commitProtectedPageUpdate,
  creationStageDigest,
  ProtectedPageWriteConflictError,
  revalidateImportedRevisionWrite,
} from 'src/service/page-access/protected-page-write';
import { publishProtectedRevision, stageProtectedRevision } from 'src/service/page-access/revision-staging';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { materializePendingEntry } from 'src/service/page-history/materialize';
import {
  conflict,
  idOf,
  isCommonRow,
  isoOf,
  isPublishedFixedRow,
  judgeScope,
  matchesImportedRevision,
  nullish,
  ok,
  pointsAt,
  readPublishedImportPageEvidence,
  readRevisionRow,
  recovery,
} from './import-page-creation-repository';

const pointerWriter = acquirePageWriteSite('repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer');

type Row = Record<string, unknown>;

/** A value that disagrees with the plan. Where several apply, the lowest rank names the refusal. */
type Finding = Readonly<{ rank: number; kind: 'mismatch' | 'unavailable'; code: ImportStepCode }>;
const mismatch = (rank: number, code: ImportStepCode): Finding => ({ rank, kind: 'mismatch', code });
const RANK = { seedRow: 1, versionRow: 2, missing: 3, pageField: 4, numbering: 5, receipt: 6, ownPolicy: 7, inherit: 8, scope: 9 } as const;

const oid = (value: string) => new Types.ObjectId(value);

type Version = Readonly<{ revision: SelectedRevisionPlan; prepared: PreparedImportedRevision | null }>;

/** The planned values one step context compares with, read from the plan once and dropped with the context. */
type Planned = Readonly<{
  declaration: PlannedPageCreation;
  target: Version;
}> &
  (Readonly<{ table: 'current'; previous: Version }> | Readonly<{ table: 'completed'; latestCompleted: Version; nextInFlight: Version | null }>);

const makeAppendedRevisionDocument = async (crowi: Crowi, pageId: Types.ObjectId, prepared: PreparedImportedRevision): Promise<RevisionDocument> => {
  const Revision = crowi.model('Revision');
  // The seed's fields without a parent, and dates from the plan rather than the schema's clock.
  const revision = new Revision({
    _id: oid(prepared.revisionId),
    page: pageId,
    path: prepared.path,
    body: prepared.body,
    format: prepared.format,
    contentType: prepared.contentType,
    type: prepared.type,
    author: oid(prepared.authorId),
    createdAt: new Date(prepared.createdAt),
    // Only an unknown date is stored.
    ...(prepared.dateKnown ? {} : { dateKnown: false }),
    meta: prepared.meta,
  });
  await revision.validate();
  return revision;
};

const declarationOf = async (info: ImportStepInfo, step: PlannedRevisionAppend): Promise<PlannedPageCreation> => {
  const declaration = await info.session.readAcceptedStep(step.index - (step.revision.sequence - 1));
  if (declaration?.kind !== 'page.create' || declaration.page.pageId !== step.pageId) throw new ImportAuthorityError();
  return declaration;
};

async function readPlanned(info: ImportStepInfo, step: PlannedRevisionAppend): Promise<Planned> {
  const { session, completedSteps } = info;
  const versionOf = async (revision: SelectedRevisionPlan): Promise<Version> => ({ revision, prepared: await session.readPreparedRevision(revision.ref) });
  const declaration = await declarationOf(info, step);
  const target = await versionOf(step.revision);
  if (step.index >= completedSteps) {
    const base = plannedVersionOf(await session.readAcceptedStep(step.index - 1), step.pageId);
    if (!base) throw new ImportAuthorityError();
    return { table: 'current', declaration, target, previous: await versionOf(base) };
  }
  const progress = await session.readPageExpectedProgress(step.pageId, completedSteps);
  return {
    table: 'completed',
    declaration,
    target,
    latestCompleted: progress.latestCompleted.revisionId === step.revision.revisionId ? target : await versionOf(progress.latestCompleted),
    nextInFlight: progress.nextInFlight ? await versionOf(progress.nextInFlight) : null,
  };
}

/** The row's state against its planned version, or why it is not that version's row at all. */
function judgeRevisionRow(declaration: PlannedPageCreation, version: Version, row: Row | null): ImportRevisionState | Finding {
  if (!row) return 'absent';
  const { revision, prepared } = version;
  const { pageId, creationId, path } = declaration.page;
  const seed = revision.sequence === 1;
  const refusal = mismatch(seed ? RANK.seedRow : RANK.versionRow, seed ? 'creation-seed-conflict' : 'revision-stage-conflict');
  if (idOf(row.page) !== pageId || !matchesImportedRevision(row, { revision, path, parentRevisionId: seed ? null : undefined }, prepared)) return refusal;
  const stage = row.authorizationStage as Row | null | undefined;
  if (
    stage &&
    (idOf(stage.id) !== revision.stageId ||
      idOf(stage.pageId) !== pageId ||
      stage.accessVectorDigest !== creationStageDigest(oid(pageId), oid(creationId)) ||
      idOf(stage.importCreationId) !== creationId)
  ) {
    return refusal;
  }
  const sequenced = row.historySequence === revision.sequence && row.historyOperationId === revision.historyOperationId;
  if (!sequenced && !(nullish(row.historySequence) && nullish(row.historyOperationId))) return mismatch(RANK.numbering, 'page-history-incomplete');
  return `${stage ? 'staged' : 'committed'}-${sequenced ? 'sequenced' : 'unassigned'}`;
}

const outboxNames = (entry: Row, revision: SelectedRevisionPlan, executionAt: string): boolean =>
  entry.type === 'content_revision' &&
  idOf(entry.entryId) === revision.historyEntryId &&
  entry.operationId === revision.historyOperationId &&
  idOf(entry.revisionId) === revision.revisionId &&
  entry.sequence === revision.sequence &&
  isoOf(entry.occurredAt) === executionAt;

/** The Page's parts no later version changes, with its receipt as this run's creation of it prepared it. */
function pageFindings(info: ImportStepInfo, declaration: PlannedPageCreation, row: Row): Finding[] {
  const { session } = info;
  const findings: Finding[] = [];
  const receipt = parseCreationReceipt(row);
  const values = importCreationValuesOf(declaration, session.planDigest);
  if (!receipt || receipt === 'malformed' || receipt.state !== 'published' || !receiptMatchesImport(values, oid(declaration.page.pageId), receipt)) {
    findings.push(mismatch(RANK.receipt, 'receipt-conflict'));
  } else if (receipt.lastFencedBy !== null) {
    findings.push(mismatch(RANK.receipt, 'creation-scope-changed'));
  }
  const tracking = row.historyTracking as { state?: unknown; trackingStartedAt?: unknown } | null | undefined;
  if (
    !isCommonRow(declaration, row) ||
    !isPublishedFixedRow(declaration, row) ||
    tracking?.state !== 'ready' ||
    isoOf(tracking.trackingStartedAt) !== session.executionAt
  ) {
    findings.push(mismatch(RANK.pageField, 'target-changed'));
  }
  return findings;
}

/** The Page's creation and its whole permission, compared once per Page; later steps read only the policy's head. */
async function policySetFindings(crowi: Crowi, declaration: PlannedPageCreation): Promise<Finding[]> {
  const { page, manifest, grants, policy } = await readPublishedImportPageEvidence(crowi, declaration);
  const findings: Finding[] = [];
  if (page.kind === 'absent') findings.push(mismatch(RANK.missing, 'target-missing'));
  else if (page.kind !== 'own') findings.push(mismatch(page.kind === 'foreign' ? RANK.receipt : RANK.pageField, page.code));
  if (declaration.policy.kind === 'own') {
    const whole = manifest.kind === 'own' && manifest.state === 'complete' && grants.kind === 'own' && grants.complete && policy.kind === 'own';
    if (!whole) findings.push(mismatch(RANK.ownPolicy, 'policy-snapshot-conflict'));
    return findings;
  }
  if (![manifest, grants, policy].every((row) => row.kind === 'absent')) findings.push(mismatch(RANK.ownPolicy, 'policy-snapshot-conflict'));
  const scope = await judgeScope(crowi, declaration);
  if (scope === 'changed') findings.push(mismatch(RANK.inherit, 'creation-scope-changed'));
  else if (scope === 'model-required') findings.push(mismatch(RANK.scope, 'page-permission-model-required'));
  else if (scope === 'unreadable') findings.push({ rank: RANK.scope, kind: 'unavailable', code: 'policy-snapshot-conflict' });
  return findings;
}

async function headFindings(crowi: Crowi, declaration: PlannedPageCreation): Promise<Finding[]> {
  const head = await readCurrentPolicy(crowi, oid(finalPolicyIdOf(declaration)));
  const own = declaration.policy.kind === 'own';
  const planned =
    declaration.policy.kind === 'own'
      ? { headRevision: declaration.policy.allocation.headRevision, authorizationEpoch: 1 }
      : { headRevision: declaration.parentScope.headRevision, authorizationEpoch: declaration.parentScope.authorizationEpoch };
  if (head && head.headRevision === planned.headRevision && head.authorizationEpoch === planned.authorizationEpoch) return [];
  return [own ? mismatch(RANK.ownPolicy, 'policy-snapshot-conflict') : mismatch(RANK.inherit, 'creation-scope-changed')];
}

const refused = (findings: readonly Finding[]): ImportHistoryObservation => {
  const [first] = [...findings].sort((a, b) => a.rank - b.rank);
  return { kind: first.kind, code: first.code };
};

export function createImportOrderedHistoryRepository(crowi: Crowi, storeIdentity: object): ImportOrderedHistoryRepository {
  /** The Pages whose permission set this instance, that is this invocation, has compared whole. */
  const verified = new Set<string>();
  const planned = new WeakMap<ImportStepContext, Promise<Planned>>();

  const acceptedStep = (info: ImportStepInfo, step: PlannedRevisionAppend): void => {
    if (info.session.storeIdentity !== storeIdentity || info.step.kind !== 'revision.append' || canonicalJson(info.step) !== canonicalJson(step)) {
      throw new ImportAuthorityError();
    }
  };
  const readable = async (context: ImportStepContext, step: PlannedRevisionAppend): Promise<ImportStepInfo> => {
    const info = await assertImportStepClaim(context);
    acceptedStep(info, step);
    return info;
  };
  const writable = async (context: ImportStepContext, step: PlannedRevisionAppend): Promise<ImportStepInfo> => {
    const info = await assertWritableImportStep(context);
    acceptedStep(info, step);
    return info;
  };
  const plannedOf = (context: ImportStepContext, info: ImportStepInfo, step: PlannedRevisionAppend): Promise<Planned> => {
    let values = planned.get(context);
    if (!values) {
      values = readPlanned(info, step);
      planned.set(context, values);
    }
    return values;
  };

  /** What a stage or a pointer move needs besides the claim: every writer arm on and no operation holding the pointers. */
  const pointerGuard = async (): Promise<PageCreationWriteOutcome | null> => {
    const refusal = recovery('page-permission-model-required');
    try {
      const { arms } = getActivationSnapshot(crowi);
      if (!arms['revision-staging'] || !arms['page-marker-producers'] || !arms['model-authority']) return refusal;
      return (await readImportPointerGate(crowi)).operationId === null ? null : refusal;
    } catch {
      return refusal;
    }
  };

  async function readEvidence(context: ImportStepContext, step: PlannedRevisionAppend): Promise<ImportHistoryObservation> {
    const info = await readable(context, step);
    const plan = await plannedOf(context, info, step);
    const { declaration, target } = plan;
    const pageId = oid(step.pageId);

    const set = verified.has(step.pageId) ? [] : await policySetFindings(crowi, declaration);
    if (set.length === 0) verified.add(step.pageId);

    const page = (await readRawPageRowForAuthorization(crowi, pageId, { collabState: true })) as Row | null;
    if (!page) return refused([...set, mismatch(RANK.missing, 'target-missing')]);
    const findings = [...set, ...pageFindings(info, declaration, page), ...(await headFindings(crowi, declaration))];
    const pointer = idOf(page.revision);
    // A missing row the table needs has to rank among the findings here: the leaf only sees a read with none.
    const readState = async (version: Version, required = pointer === version.revision.revisionId): Promise<ImportRevisionState> => {
      const state = judgeRevisionRow(declaration, version, await readRevisionRow(crowi, version.revision.revisionId));
      if (typeof state !== 'string') {
        findings.push(state);
        return 'absent';
      }
      if (state === 'absent' && required) findings.push(mismatch(RANK.missing, 'target-missing'));
      return state;
    };

    const pointed = plan.table === 'current' ? [plan.previous, target] : [plan.latestCompleted, ...(plan.nextInFlight ? [plan.nextInFlight] : [])];
    if (!pointed.some((version) => pointsAt(page, version.revision))) findings.push(mismatch(RANK.pageField, 'target-changed'));
    const sequence = page.historySequence;
    if (!Number.isSafeInteger(sequence)) findings.push(mismatch(RANK.numbering, 'page-history-incomplete'));

    let outboxRevisionId: string | null = null;
    const entry = page.pendingHistoryEntry as Row | null | undefined;
    if (entry) {
      const candidates = plan.table === 'current' ? [target] : [target, ...(plan.nextInFlight ? [plan.nextInFlight] : [])];
      const named = candidates.find((version) => outboxNames(entry, version.revision, info.session.executionAt));
      if (named) outboxRevisionId = named.revision.revisionId;
      else findings.push(mismatch(RANK.numbering, 'page-history-incomplete'));
    }

    const targetState = await readState(target, plan.table === 'completed' || pointer === target.revision.revisionId);
    const head = { headIds: { revisionId: pointer ?? '', sequence: sequence as number }, outboxRevisionId, target: targetState };
    let observation: ImportHistoryObservation;
    if (plan.table === 'current') {
      observation = { kind: 'observed', table: 'current', ...head, previous: await readState(plan.previous, true) };
    } else {
      const { latestCompleted, nextInFlight } = plan;
      observation = {
        kind: 'observed',
        table: 'completed',
        ...head,
        latestCompleted: latestCompleted === target ? targetState : await readState(latestCompleted, true),
        // Only a Page pointing at the version in flight has anything of it to judge.
        nextInFlight: nextInFlight && pointer === nextInFlight.revision.revisionId ? await readState(nextInFlight) : null,
      };
    }
    return findings.length > 0 ? refused(findings) : observation;
  }

  async function stage(context: ImportStepContext, step: PlannedRevisionAppend, prepared: PreparedImportedRevision): Promise<PageCreationWriteOutcome> {
    const info = await writable(context, step);
    const guard = await pointerGuard();
    if (guard) return guard;
    const { declaration } = await plannedOf(context, info, step);
    const pageId = oid(step.pageId);
    const creationId = oid(declaration.page.creationId);
    const revision = await makeAppendedRevisionDocument(crowi, pageId, prepared);
    const outcome = await stageProtectedRevision(crowi, {
      revision,
      identity: { revisionId: revision._id, stageId: oid(step.revision.stageId) },
      pageId,
      accessVectorDigest: creationStageDigest(pageId, creationId),
      importCreationId: creationId,
    });
    if (outcome.kind === 'accepted') return ok;
    return outcome.kind === 'lost' ? conflict('revision-stage-conflict') : recovery('storage-error');
  }

  async function moveImportedRevisionPointer(context: ImportStepContext, step: PlannedRevisionAppend): Promise<PageCreationWriteOutcome> {
    const info = await writable(context, step);
    const guard = await pointerGuard();
    if (guard) return guard;
    const plan = await plannedOf(context, info, step);
    if (plan.table !== 'current') throw new ImportAuthorityError();
    const { declaration, previous } = plan;
    const base = previous.revision;
    const revisionId = oid(step.revision.revisionId);
    const begun = await beginImportedRevisionWrite(crowi, context, oid(step.pageId));
    if (begun.kind !== 'ok') return conflict('target-changed');
    const validation = await revalidateImportedRevisionWrite(crowi, begun.base, {
      revision: oid(base.revisionId),
      'creationReceipt.creationId': oid(declaration.page.creationId),
      'creationReceipt.state': 'published',
      'creationReceipt.importOwner.runId': info.session.runId,
      'creationReceipt.importOwner.planDigest': info.session.planDigest,
      'historyTracking.state': 'ready',
      historySequence: step.revision.sequence - 1,
      pendingHistoryEntry: null,
      lastUpdateUser: oid(base.authorId),
      updatedAt: new Date(base.createdAt),
    });
    if (validation.kind !== 'ok') return conflict('target-changed');
    try {
      await commitProtectedPageUpdate(crowi, {
        validation,
        command: 'import-revision-append',
        commandSet: buildContentCommandSet({
          revisionId,
          contentType: 'markdown',
          actorId: oid(step.revision.authorId),
          updatedAt: new Date(step.revision.createdAt),
        }),
        write: (filter, update) => pointerWriter.updateOne(crowi, filter, update),
      });
    } catch (err) {
      if (err instanceof ProtectedPageWriteConflictError) return conflict('target-changed');
      throw err;
    }
    return ok;
  }

  return Object.freeze({
    storeIdentity,
    readEvidence,
    stage,
    movePointer: moveImportedRevisionPointer,

    async publishStage(context, step) {
      await writable(context, step);
      const outcome = await publishProtectedRevision(crowi, {
        revisionId: oid(step.revision.revisionId),
        pageId: oid(step.pageId),
        stageId: oid(step.revision.stageId),
      });
      return outcome.kind === 'accepted' ? ok : recovery('page-history-incomplete');
    },

    async allocateSequence(context, step) {
      const info = await writable(context, step);
      const outcome = await allocateContentSequence(crowi, oid(step.pageId), oid(step.revision.revisionId), {
        importReservation: {
          entryId: oid(step.revision.historyEntryId),
          operationId: step.revision.historyOperationId,
          occurredAt: new Date(info.session.executionAt),
          expectedSequence: step.revision.sequence,
        },
      });
      if (outcome.allocated) return ok;
      return outcome.reason === 'not-eligible' ? conflict('page-history-incomplete') : recovery('storage-error');
    },

    async settleOutbox(context, step) {
      await writable(context, step);
      // The entry was compared with the planned one by the read this follows; a failure leaves it for the next run.
      await materializePendingEntry(crowi, oid(step.pageId));
      return ok;
    },
  } satisfies ImportOrderedHistoryRepository);
}

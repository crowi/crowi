import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded, isObjectId, sameObjectId } from 'src/models/authorization-model-support';
import type { RevisionDocument } from 'src/models/revision';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from '../page-authorization-evaluator';
import {
  classifyRevisionStageBoundary,
  type RevisionStageAttemptIdentity,
  type RevisionStageBoundaryOutcome,
  type RevisionStageReadback,
} from './protected-page-write';
import { revisionStageOf } from './revision-reachability';

/**
 * Revision staging for the protected content writers. A writer that changes a Page's content pointer saves its
 * candidate Revision staged — invisible to every reader — then moves the Page pointer with the base-pinned
 * compare-and-set, and only then publishes the candidate. Before it inserts its own candidate it publishes the
 * Revisions its base points at, so a Revision that was ever canonical stays readable in history after a later
 * writer supersedes it, and a losing writer's candidate stays invisible.
 *
 * Each of the four steps — publish the base, insert the stage, the Page compare-and-set, publish the candidate —
 * is judged after a lost acknowledgement from a primary read-back, never from whether the call threw: the exact
 * target is accepted, the untouched state is not applied, another state is a loss, and a missing or corrupt row
 * cannot be judged. Nothing here deletes a candidate to compensate for an outcome it could not judge.
 *
 * This module never writes the Page; the Page compare-and-set is the command's own site.
 */

type RevisionRow = { _id: Types.ObjectId; page?: unknown; authorizationStage?: unknown };

const STAGE_PROJECTION = { _id: 1, page: 1, authorizationStage: 1 } as const;

async function readRevisionRowPrimary(crowi: Crowi, id: Types.ObjectId): Promise<RevisionRow | null | 'unreadable'> {
  const Revision = crowi.model('Revision');
  try {
    return (await Revision.collection.findOne({ _id: id }, { projection: STAGE_PROJECTION, readPreference: 'primary' })) as RevisionRow | null;
  } catch {
    return 'unreadable';
  }
}

// ---------------------------------------------------------------------------------------------
// Insert the stage
// ---------------------------------------------------------------------------------------------

export interface StageProtectedRevisionInput {
  /** The prepared candidate; its id is the attempt's revision id. */
  revision: RevisionDocument;
  identity: RevisionStageAttemptIdentity;
  pageId: Types.ObjectId;
  accessVectorDigest: string;
  importCreationId?: Types.ObjectId;
}

/**
 * Insert the candidate staged. The write is an insert and nothing else: a retry with the same identity that finds
 * its own row is a success, and a row under the same id with any other stage (or none — a Revision already
 * published) is another write, never overwritten, so a resend cannot hide a Revision that was once canonical.
 */
export async function stageProtectedRevision(crowi: Crowi, input: StageProtectedRevisionInput): Promise<RevisionStageBoundaryOutcome> {
  if (!input.revision._id.equals(input.identity.revisionId)) return { kind: 'recovery-required', code: 'corrupt-evidence' };
  input.revision.authorizationStage = {
    id: input.identity.stageId,
    pageId: input.pageId,
    accessVectorDigest: input.accessVectorDigest,
    ...(input.importCreationId ? { importCreationId: input.importCreationId } : {}),
  };
  const Revision = crowi.model('Revision');
  try {
    await input.revision.validate();
    await Revision.collection.insertOne(input.revision.toObject({ depopulate: true }));
    input.revision.isNew = false;
    return { kind: 'accepted' };
  } catch {
    const outcome = classifyRevisionStageBoundary('insert-stage', await readbackStageInsert(crowi, input));
    if (outcome.kind === 'accepted') input.revision.isNew = false;
    return outcome;
  }
}

async function readbackStageInsert(crowi: Crowi, input: StageProtectedRevisionInput): Promise<RevisionStageReadback> {
  const row = await readRevisionRowPrimary(crowi, input.identity.revisionId);
  if (row === 'unreadable') return 'primary-unreadable';
  if (row === null) return 'base';
  const stage = revisionStageOf(row);
  if (stage.kind === 'corrupt') return 'corrupt';
  if (stage.kind === 'ok' && stage.stage.id.equals(input.identity.stageId) && stage.stage.pageId.equals(input.pageId)) return 'target';
  return 'other';
}

// ---------------------------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------------------------

export interface PublishProtectedRevisionInput {
  revisionId: Types.ObjectId;
  pageId: Types.ObjectId;
  stageId: Types.ObjectId;
}

/**
 * Remove the stage of exactly this attempt's row: the update matches only the row whose id, Page and stage id are
 * the attempt's own. A row that is already committed under the same Page is the published target.
 */
export async function publishProtectedRevision(crowi: Crowi, input: PublishProtectedRevisionInput): Promise<RevisionStageBoundaryOutcome> {
  const Revision = crowi.model('Revision');
  try {
    const result = await Revision.collection.updateOne(
      { _id: input.revisionId, page: input.pageId, 'authorizationStage.id': input.stageId, 'authorizationStage.pageId': input.pageId },
      { $unset: { authorizationStage: '' } },
    );
    if (result.matchedCount === 1) return { kind: 'accepted' };
  } catch {
    // Judged from the primary below, like a miss.
  }
  return classifyRevisionStageBoundary('publish-candidate', await readbackPublish(crowi, input));
}

async function readbackPublish(crowi: Crowi, input: PublishProtectedRevisionInput): Promise<RevisionStageReadback> {
  const row = await readRevisionRowPrimary(crowi, input.revisionId);
  if (row === 'unreadable') return 'primary-unreadable';
  if (row === null) return 'missing';
  if (!isObjectId(row.page) || !row.page.equals(input.pageId)) return 'other';
  const stage = revisionStageOf(row);
  if (stage.kind === 'absent') return 'target';
  if (stage.kind === 'corrupt') return 'corrupt';
  return stage.stage.id.equals(input.stageId) ? 'base' : 'other';
}

/**
 * Publish whatever the base points at before a new candidate can supersede it. Each staged base pointer is
 * published under its own stage id; a committed one needs nothing. A base pointer whose row is missing or
 * corrupt, or names another Page, cannot be judged and stops the write.
 */
export async function publishProtectedBaseRevisions(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; pointers: readonly (Types.ObjectId | null)[] },
): Promise<RevisionStageBoundaryOutcome> {
  const seen = new Set<string>();
  for (const pointer of input.pointers) {
    if (pointer === null || seen.has(pointer.toHexString())) continue;
    seen.add(pointer.toHexString());
    const row = await readRevisionRowPrimary(crowi, pointer);
    if (row === 'unreadable') return classifyRevisionStageBoundary('publish-base', 'primary-unreadable');
    if (row === null) return classifyRevisionStageBoundary('publish-base', 'missing');
    const stage = revisionStageOf(row);
    if (stage.kind === 'absent') continue;
    if (stage.kind === 'corrupt' || !isObjectId(row.page) || !row.page.equals(input.pageId) || !stage.stage.pageId.equals(input.pageId)) {
      return classifyRevisionStageBoundary('publish-base', 'corrupt');
    }
    const published = await publishProtectedRevision(crowi, { revisionId: pointer, pageId: input.pageId, stageId: stage.stage.id });
    if (published.kind !== 'accepted') return published;
  }
  return { kind: 'accepted' };
}

// ---------------------------------------------------------------------------------------------
// The Page compare-and-set, judged from the primary
// ---------------------------------------------------------------------------------------------

export interface PageCasReadbackInput {
  pageId: Types.ObjectId;
  /** The pointers and epoch the attempt began from. */
  base: { revision: Types.ObjectId | null; currentRevision: Types.ObjectId | null; collabLifecycleVersion: number };
  /** What the command set wrote. */
  target: { revision: Types.ObjectId; currentRevision: Types.ObjectId | null; collabLifecycleVersion: number | null };
  /** The staged candidate, when staging is on. */
  candidate: { revisionId: Types.ObjectId; stageId: Types.ObjectId } | null;
}

/**
 * Judge a Page compare-and-set whose answer was lost. The Page at exactly the target pointers and epoch is
 * accepted; still at the base, not applied. A Page that has already moved past the target is still accepted when
 * the candidate's own stage is gone — only a later writer's base publish removes it, and that happens only to a
 * Revision that was canonical. A Page anywhere else is a loss; a missing or unreadable one cannot be judged.
 */
export async function classifyPageCasReadback(crowi: Crowi, input: PageCasReadbackInput): Promise<RevisionStageBoundaryOutcome> {
  let evidence: PageVersionEvidence | null;
  try {
    evidence = await loadRawPageVersionEvidence(crowi, input.pageId);
  } catch (err) {
    return classifyRevisionStageBoundary('page-cas', err instanceof PageEvidenceMalformedError ? 'corrupt' : 'primary-unreadable');
  }
  if (!evidence) return classifyRevisionStageBoundary('page-cas', 'missing');
  const atTarget =
    sameObjectId(evidence.revision, input.target.revision) &&
    (input.target.currentRevision === null || sameObjectId(evidence.currentRevision, input.target.currentRevision)) &&
    (input.target.collabLifecycleVersion === null || evidence.collabLifecycleVersion === input.target.collabLifecycleVersion);
  if (atTarget) return classifyRevisionStageBoundary('page-cas', 'target');
  const atBase =
    sameObjectId(evidence.revision, input.base.revision) &&
    sameObjectId(evidence.currentRevision, input.base.currentRevision) &&
    evidence.collabLifecycleVersion === input.base.collabLifecycleVersion;
  if (atBase) return classifyRevisionStageBoundary('page-cas', 'base');
  if (input.candidate) {
    const row = await readRevisionRowPrimary(crowi, input.candidate.revisionId);
    if (row === 'unreadable') return classifyRevisionStageBoundary('page-cas', 'primary-unreadable');
    if (row !== null && isObjectId(row.page) && row.page.equals(input.pageId) && revisionStageOf(row).kind === 'absent') {
      return classifyRevisionStageBoundary('page-cas', 'target');
    }
  }
  return classifyRevisionStageBoundary('page-cas', 'other');
}

// ---------------------------------------------------------------------------------------------
// The sweep stage
// ---------------------------------------------------------------------------------------------

export type RevisionSweepCursorAfter = { pageId: Types.ObjectId; revisionId: Types.ObjectId };

export type RevisionSweepIssue = { code: 'stage-corrupt' | 'stage-conflict' | 'import-stage-pending'; pageId?: string; revisionId?: string };

export interface SweepStagedRevisionsResult {
  published: number;
  issues: RevisionSweepIssue[];
  /** null when the scan reached the end. */
  next: RevisionSweepCursorAfter | null;
}

/**
 * One bounded batch of the administrator sweep over staged Revisions, in (stage Page, id) order. A staged row that
 * is the canonical pointer of its Page is published under its own stage id — the accepted write whose publish was
 * lost. Any other staged row is a candidate that did not win: it stays staged and invisible, and nothing here
 * deletes it, since an active writer may still be between its insert and its compare-and-set. A row whose stage or
 * Page cannot be understood is reported with its ids and a fixed code only.
 */
export async function sweepStagedRevisions(
  crowi: Crowi,
  input: { after: RevisionSweepCursorAfter | null; batchSize: number },
): Promise<SweepStagedRevisionsResult> {
  const Revision = crowi.model('Revision');
  // Only a stage that names its Page by id can be judged against a Page; any other stage is unreachable by every reader already.
  // `$exists` keeps the query provably inside the partial index's filter.
  const filter: Record<string, unknown> = { 'authorizationStage.pageId': { $exists: true, $type: 'objectId' } };
  if (input.after) {
    filter.$or = [
      { 'authorizationStage.pageId': { $gt: input.after.pageId } },
      { 'authorizationStage.pageId': input.after.pageId, _id: { $gt: input.after.revisionId } },
    ];
  }
  const rows = (await guarded('revision', () =>
    Revision.collection
      .find(filter, { projection: STAGE_PROJECTION, sort: { 'authorizationStage.pageId': 1, _id: 1 }, limit: input.batchSize + 1, readPreference: 'primary' })
      .toArray(),
  )) as RevisionRow[];
  const batch = rows.slice(0, input.batchSize);
  const result: SweepStagedRevisionsResult = { published: 0, issues: [], next: null };

  for (const row of batch) {
    const stage = revisionStageOf(row);
    const revisionId = row._id.toHexString();
    if (stage.kind !== 'ok' || !isObjectId(row.page) || !row.page.equals(stage.stage.pageId)) {
      result.issues.push({ code: 'stage-corrupt', revisionId });
      continue;
    }
    // A data import's seed is the import's own to publish: neither published nor removed here, published or not.
    if (stage.stage.importCreationId !== undefined) {
      result.issues.push({ code: 'import-stage-pending', pageId: stage.stage.pageId.toHexString(), revisionId });
      continue;
    }
    let evidence: PageVersionEvidence | null;
    try {
      evidence = await loadRawPageVersionEvidence(crowi, stage.stage.pageId);
    } catch (err) {
      if (!(err instanceof PageEvidenceMalformedError)) throw err;
      result.issues.push({ code: 'stage-corrupt', pageId: stage.stage.pageId.toHexString(), revisionId });
      continue;
    }
    const canonical = evidence !== null && (sameObjectId(evidence.revision, row._id) || sameObjectId(evidence.currentRevision, row._id));
    if (!canonical) continue;
    const published = await publishProtectedRevision(crowi, { revisionId: row._id, pageId: stage.stage.pageId, stageId: stage.stage.id });
    if (published.kind === 'accepted') result.published += 1;
    else
      result.issues.push({
        code: published.kind === 'recovery-required' ? 'stage-corrupt' : 'stage-conflict',
        pageId: stage.stage.pageId.toHexString(),
        revisionId,
      });
  }

  const last = batch[batch.length - 1];
  if (rows.length > input.batchSize && last) result.next = { pageId: (last.authorizationStage as { pageId: Types.ObjectId }).pageId, revisionId: last._id };
  return result;
}

// ---------------------------------------------------------------------------------------------
// The staged seed of a creation
// ---------------------------------------------------------------------------------------------

export type StagedCreationSeed = { kind: 'ok'; revision: RevisionDocument } | { kind: 'missing' } | { kind: 'other' } | { kind: 'unreadable' };

/**
 * The seed a creation staged before its Page was inserted, read by its fixed id from the primary. It is this
 * creation's own only when it is still staged under the creation's stage id and Page; a row that was published,
 * restaged or belongs elsewhere is `other`, never adopted.
 */
export async function loadStagedCreationSeed(
  crowi: Crowi,
  input: { revisionId: Types.ObjectId; pageId: Types.ObjectId; stageId: Types.ObjectId },
): Promise<StagedCreationSeed> {
  const Revision = crowi.model('Revision');
  let row: Record<string, unknown> | null;
  try {
    row = (await Revision.collection.findOne({ _id: input.revisionId }, { readPreference: 'primary' })) as Record<string, unknown> | null;
  } catch {
    return { kind: 'unreadable' };
  }
  if (!row) return { kind: 'missing' };
  const stage = revisionStageOf(row as RevisionRow);
  if (stage.kind !== 'ok' || !isObjectId(row.page) || !row.page.equals(input.pageId)) return { kind: 'other' };
  if (!stage.stage.id.equals(input.stageId) || !stage.stage.pageId.equals(input.pageId)) return { kind: 'other' };
  return { kind: 'ok', revision: Revision.hydrate(row) as RevisionDocument };
}

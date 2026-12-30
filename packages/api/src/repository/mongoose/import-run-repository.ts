import type { Digest } from '@crowi/import-contract';
import { type InsertManyOptions, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { canonicalJson, type ExpectedIndex, hasExpectedIndex, isObjectId, isRecord, mongoErrorCode } from 'src/models/authorization-model-support';
import {
  IMPORT_COUNT_KINDS,
  type ImportClaim,
  type ImportCountKind,
  type ImportFinishProgress,
  type ImportFinishStage,
  type ImportRunId,
  type ImportRunRecord,
  type ImportRunRepository,
  ImportRunRepositoryError,
  type ImportRunState,
  type ImportStop,
  type NewImportRunRecord,
} from 'src/repository/import-run-repository';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

const WRITE = { writeConcern: { w: 'majority' as const, j: true } };

const RUN_ID = /^[0-9a-f]{24}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const STATES: readonly ImportRunState[] = ['unstarted', 'writing', 'written', 'complete'];
const STAGES: readonly ImportFinishStage[] = ['backlink', 'search', 'final-check'];
const BACKLINK_PROGRESS: readonly ImportFinishProgress['backlink'][] = ['pending', 'done'];
const SEARCH_PROGRESS: readonly ImportFinishProgress['search'][] = ['pending', 'rebuilt', 'live-query', 'not-applicable'];
const FINAL_CHECK_PROGRESS: readonly ImportFinishProgress['finalCheck'][] = ['pending', 'done'];
const PENDING_PROGRESS: ImportFinishProgress = { backlink: 'pending', search: 'pending', finalCheck: 'pending' };

const EXPECTED_INDEXES: readonly ExpectedIndex[] = [
  { key: { sourceIdentityDigest: 1 }, unique: true },
  { key: { 'claim.active': 1 }, unique: true, partialFilterExpression: { 'claim.active': true } },
];

const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTotal = (value: unknown): value is number => isCount(value) && value > 0;
const byteLengthWithin = (value: unknown, max: number): value is string => typeof value === 'string' && value !== '' && Buffer.byteLength(value) <= max;
const isValidDate = (value: unknown): value is Date => value instanceof Date && !Number.isNaN(value.getTime());

const isCanonicalIso = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return isValidDate(date) && date.toISOString() === value;
};

const isClaimFields = (claim: Record<string, unknown>): boolean =>
  claim.active === true &&
  matches(claim.token, UUID) &&
  byteLengthWithin(claim.host, 255) &&
  typeof claim.pid === 'number' &&
  Number.isInteger(claim.pid) &&
  claim.pid >= 1 &&
  claim.pid <= 2147483647;

const isClaim = (claim: unknown): claim is ImportClaim => isRecord(claim) && isClaimFields(claim) && isCanonicalIso(claim.processStartedAt);

const isStop = (stop: unknown): stop is ImportStop =>
  isRecord(stop) &&
  (stop.stepIndex === null || isCount(stop.stepIndex)) &&
  matches(stop.code, STOP_CODE) &&
  (stop.stage === undefined || (stop.stepIndex === null && STAGES.includes(stop.stage as ImportFinishStage)));

/** The stop as it is stored and returned: no other key, and no `stage` key when there is none. */
const stopValue = ({ stepIndex, code, stage }: ImportStop): ImportStop => ({ stepIndex, code, ...(stage === undefined ? {} : { stage }) });

const isProgress = (value: unknown): value is ImportFinishProgress =>
  isRecord(value) &&
  Object.keys(value).length === 3 &&
  BACKLINK_PROGRESS.includes(value.backlink as ImportFinishProgress['backlink']) &&
  SEARCH_PROGRESS.includes(value.search as ImportFinishProgress['search']) &&
  FINAL_CHECK_PROGRESS.includes(value.finalCheck as ImportFinishProgress['finalCheck']);

const progressValue = ({ backlink, search, finalCheck }: ImportFinishProgress): ImportFinishProgress => ({ backlink, search, finalCheck });

const sameProgress = (actual: ImportFinishProgress | undefined, expected: ImportFinishProgress): boolean =>
  canonicalJson(actual ?? PENDING_PROGRESS) === canonicalJson(expected);

/** One stage moves, between pending and done. A finished search never turns into another kind of finished search. */
const isProgressStep = (expected: ImportFinishProgress, next: ImportFinishProgress): boolean => {
  if (expected.finalCheck !== 'pending' || next.finalCheck !== 'pending') return false;
  const backlinkMoves = expected.backlink !== next.backlink;
  const searchMoves = expected.search !== next.search;
  if (backlinkMoves === searchMoves) return false;
  return backlinkMoves || expected.search === 'pending' || next.search === 'pending';
};

const invalidRun = () => new ImportRunRepositoryError('run-invalid');

export function parseImportRunRecord(row: unknown): ImportRunRecord {
  if (!isRecord(row)) throw invalidRun();
  const { _id, sourceIdentityDigest, bundleDigest, planDigest, summary, buildVersion, state, completedSteps, claim, lastStop, createdAt, updatedAt } = row;
  const { finishProgress } = row;
  if (!isObjectId(_id) || !matches(sourceIdentityDigest, DIGEST) || !matches(bundleDigest, DIGEST) || !matches(planDigest, DIGEST)) {
    throw invalidRun();
  }
  if (!isRecord(summary) || !isRecord(summary.adapter) || !isRecord(summary.counts)) throw invalidRun();
  const { prefix, totalSteps } = summary;
  const { name, version } = summary.adapter;
  if (typeof prefix !== 'string' || typeof name !== 'string' || typeof version !== 'string' || !isTotal(totalSteps)) throw invalidRun();
  const rawCounts = summary.counts;
  const counts = {} as Record<ImportCountKind, number>;
  for (const kind of IMPORT_COUNT_KINDS) {
    const value = rawCounts[kind];
    if (!isCount(value)) throw invalidRun();
    counts[kind] = value;
  }
  if (!byteLengthWithin(buildVersion, 256) || !STATES.includes(state as ImportRunState) || !isCount(completedSteps)) throw invalidRun();
  const stepsDone = state === 'written' || state === 'complete';
  if (stepsDone ? completedSteps !== totalSteps : completedSteps >= totalSteps) throw invalidRun();
  let progress: ImportFinishProgress | undefined;
  if (finishProgress !== undefined) {
    if (!stepsDone || !isProgress(finishProgress)) throw invalidRun();
    progress = progressValue(finishProgress);
  }
  if (state === 'written' && progress && progress.finalCheck !== 'pending') throw invalidRun();
  if (state === 'complete' && !(progress?.backlink === 'done' && progress.search !== 'pending' && progress.finalCheck === 'done')) throw invalidRun();
  if (!isValidDate(createdAt) || !isValidDate(updatedAt)) throw invalidRun();

  let parsedClaim: ImportClaim | null = null;
  if (claim !== null) {
    if (!isRecord(claim) || !isClaimFields(claim) || !isValidDate(claim.processStartedAt)) throw invalidRun();
    parsedClaim = {
      active: true,
      token: claim.token as string,
      host: claim.host as string,
      pid: claim.pid as number,
      processStartedAt: claim.processStartedAt.toISOString(),
    };
  }
  let parsedStop: ImportStop | null = null;
  if (lastStop !== null) {
    if (!isStop(lastStop) || (lastStop.stepIndex !== null && lastStop.stepIndex >= totalSteps)) throw invalidRun();
    if (lastStop.stage !== undefined && state !== 'written') throw invalidRun();
    parsedStop = stopValue(lastStop);
  }

  return {
    runId: _id.toHexString(),
    sourceIdentityDigest,
    bundleDigest,
    planDigest,
    summary: { prefix, adapter: { name, version }, totalSteps, counts },
    buildVersion,
    state: state as ImportRunState,
    completedSteps,
    claim: parsedClaim,
    lastStop: parsedStop,
    ...(progress ? { finishProgress: progress } : {}),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function isNewRecord(record: NewImportRunRecord): boolean {
  const { summary } = record;
  return (
    matches(record.runId, RUN_ID) &&
    matches(record.sourceIdentityDigest, DIGEST) &&
    matches(record.bundleDigest, DIGEST) &&
    matches(record.planDigest, DIGEST) &&
    isRecord(summary) &&
    typeof summary.prefix === 'string' &&
    isRecord(summary.adapter) &&
    typeof summary.adapter.name === 'string' &&
    typeof summary.adapter.version === 'string' &&
    isTotal(summary.totalSteps) &&
    isRecord(summary.counts) &&
    IMPORT_COUNT_KINDS.every((kind) => isCount(summary.counts[kind])) &&
    byteLengthWithin(record.buildVersion, 256) &&
    record.state === 'unstarted' &&
    record.completedSteps === 0 &&
    isClaim(record.claim) &&
    record.lastStop === null
  );
}

const storedClaim = (claim: ImportClaim) => ({
  active: claim.active,
  token: claim.token,
  host: claim.host,
  pid: claim.pid,
  processStartedAt: new Date(claim.processStartedAt),
});

/** A stop naming a step the run does not have would make the row unreadable, so the filter excludes it. */
const stepExists = (stop: ImportStop | null | 'keep') =>
  stop !== 'keep' && stop !== null && stop.stepIndex !== null ? { 'summary.totalSteps': { $gt: stop.stepIndex } } : {};

/** A stage belongs to the finishing, which only a written run is in. */
const stageFits = (stop: ImportStop | null | 'keep') => (stop !== 'keep' && stop?.stage !== undefined ? { state: 'written' } : {});

/** A row that never recorded progress has every stage pending. */
const progressIs = (expected: ImportFinishProgress) => {
  const stored = {
    'finishProgress.backlink': expected.backlink,
    'finishProgress.search': expected.search,
    'finishProgress.finalCheck': expected.finalCheck,
  };
  return sameProgress(undefined, expected) ? { $or: [{ finishProgress: { $exists: false } }, stored] } : stored;
};

const sameStop = (actual: ImportStop | null, expected: ImportStop | null): boolean => canonicalJson(actual) === canonicalJson(expected);

/** The claim, step and stop arguments every claim-holding write starts from. */
const isHolderArgs = (runId: unknown, token: unknown, index: unknown): boolean => matches(runId, RUN_ID) && matches(token, UUID) && isCount(index);

export function createImportRunRepository(crowi: Crowi): ImportRunRepository {
  const runs = () => crowi.model('ImportRun');

  const readOne = async (filter: Record<string, unknown>): Promise<ImportRunRecord | null> => {
    let row: unknown;
    try {
      row = await runs().findOne(filter).read('primary').lean().exec();
    } catch {
      throw new ImportRunRepositoryError('storage-error');
    }
    return row === null ? null : parseImportRunRecord(row);
  };
  const readById = (runId: ImportRunId) => readOne({ _id: new Types.ObjectId(runId) });

  /**
   * Runs one write. A write that throws may or may not have been applied, so the row is read back once and `settle`
   * decides from it; `settle` returning null means the run is still the caller's and the change is not there.
   */
  const write = async (
    runId: ImportRunId,
    apply: () => Promise<boolean>,
    settle: (row: ImportRunRecord | null, error: unknown) => 'ok' | 'mismatch' | null,
  ): Promise<'ok' | 'mismatch'> => {
    try {
      return (await apply()) ? 'ok' : 'mismatch';
    } catch (error) {
      const outcome = settle(await readById(runId), error);
      if (outcome === null) throw new ImportRunRepositoryError('storage-error');
      return outcome;
    }
  };

  const update = async (filter: Record<string, unknown>, change: Record<string, unknown>): Promise<boolean> =>
    (await runs().updateOne(filter, change, WRITE).exec()).matchedCount === 1;

  const held = (runId: ImportRunId, token: string, index: number) => ({ _id: new Types.ObjectId(runId), 'claim.token': token, completedSteps: index });

  /** For the writes that end with the claim still held: done is visible in the row the caller still owns. */
  const settleHeld = (token: string, applied: (row: ImportRunRecord) => boolean) => (row: ImportRunRecord | null) => {
    if (row?.claim?.token !== token) return 'mismatch';
    return applied(row) ? 'ok' : null;
  };

  /** For the writes that give the claim up. */
  const settleReleased = (token: string, applied: (row: ImportRunRecord) => boolean) => (row: ImportRunRecord | null) => {
    if (row?.claim?.token === token) return null;
    return row && row.claim === null && applied(row) ? 'ok' : 'mismatch';
  };

  /** A written run with every step done, still the caller's, at exactly the progress the caller saw. */
  const finishing = (runId: ImportRunId, planDigest: Digest, token: string, index: number, expected: ImportFinishProgress) => ({
    ...held(runId, token, index),
    planDigest,
    state: 'written',
    'summary.totalSteps': index,
    ...progressIs(expected),
  });

  return {
    async list() {
      let rows: unknown[];
      try {
        rows = await runs().find({}).sort({ _id: 1 }).read('primary').lean().exec();
      } catch {
        throw new ImportRunRepositoryError('storage-error');
      }
      return rows.map(parseImportRunRecord);
    },

    async read(runId) {
      if (!matches(runId, RUN_ID)) throw invalidRun();
      return readById(runId);
    },

    async readBySource(sourceIdentityDigest) {
      if (!matches(sourceIdentityDigest, DIGEST)) throw invalidRun();
      return readOne({ sourceIdentityDigest });
    },

    async readClaimed() {
      return readOne({ 'claim.active': true });
    },

    async insert(record) {
      if (!isRecord(record) || !isNewRecord(record)) return 'mismatch';
      const { runId, claim, summary } = record;
      if (claim === null) return 'mismatch';
      const counts = Object.fromEntries(IMPORT_COUNT_KINDS.map((kind) => [kind, summary.counts[kind]]));
      return write(
        runId,
        async () => {
          await runs().insertMany(
            [
              {
                _id: new Types.ObjectId(runId),
                sourceIdentityDigest: record.sourceIdentityDigest,
                bundleDigest: record.bundleDigest,
                planDigest: record.planDigest,
                summary: {
                  prefix: summary.prefix,
                  adapter: { name: summary.adapter.name, version: summary.adapter.version },
                  totalSteps: summary.totalSteps,
                  counts,
                },
                buildVersion: record.buildVersion,
                state: record.state,
                completedSteps: record.completedSteps,
                claim: storedClaim(claim),
                lastStop: null,
              },
            ],
            // Mongoose forwards these to the driver, which takes `writeConcern`; its own option type omits it.
            WRITE as InsertManyOptions,
          );
          return true;
        },
        (row, error) => {
          if (row?.planDigest === record.planDigest && row.claim?.token === claim.token) return 'ok';
          return isDuplicateKeyError(error) ? 'mismatch' : null;
        },
      );
    },

    async claim(runId, planDigest: Digest, expectedState, expectedCompletedSteps, claim) {
      if (!matches(runId, RUN_ID) || !matches(planDigest, DIGEST) || !STATES.includes(expectedState) || !isCount(expectedCompletedSteps) || !isClaim(claim)) {
        return 'mismatch';
      }
      const filter = { _id: new Types.ObjectId(runId), planDigest, state: expectedState, completedSteps: expectedCompletedSteps, claim: null };
      try {
        return (await update(filter, { $set: { claim: storedClaim(claim) } })) ? 'ok' : 'mismatch';
      } catch (error) {
        // Another run holds the single claim.
        if (isDuplicateKeyError(error)) return 'mismatch';
        const row = await readById(runId);
        if (row?.claim?.token === claim.token) return 'ok';
        if (row?.claim) return 'mismatch';
        throw new ImportRunRepositoryError('storage-error');
      }
    },

    async assertClaim(runId, planDigest, token) {
      if (!matches(runId, RUN_ID) || !matches(planDigest, DIGEST)) throw invalidRun();
      const row = matches(token, UUID) ? await readOne({ _id: new Types.ObjectId(runId), planDigest, 'claim.token': token }) : null;
      if (row === null) throw new ImportRunRepositoryError('claim-lost');
      return row;
    },

    async markWriting(runId, token, index) {
      if (!isHolderArgs(runId, token, index)) return 'mismatch';
      return write(
        runId,
        () => update({ ...held(runId, token, index), state: 'unstarted' }, { $set: { state: 'writing' } }),
        settleHeld(token, (row) => row.state === 'writing'),
      );
    },

    async advance(runId, token, index, totalSteps) {
      if (!isHolderArgs(runId, token, index) || !isTotal(totalSteps) || index >= totalSteps - 1) return 'mismatch';
      return write(
        runId,
        () =>
          update({ ...held(runId, token, index), state: { $in: ['unstarted', 'writing'] }, 'summary.totalSteps': totalSteps }, { $inc: { completedSteps: 1 } }),
        settleHeld(token, (row) => row.completedSteps === index + 1),
      );
    },

    async finish(runId, token, index, totalSteps, expectedState) {
      if (!isHolderArgs(runId, token, index) || !isTotal(totalSteps) || index !== totalSteps - 1) return 'mismatch';
      if (expectedState !== 'unstarted' && expectedState !== 'writing') return 'mismatch';
      return write(
        runId,
        () =>
          update(
            { ...held(runId, token, index), state: expectedState, 'summary.totalSteps': totalSteps },
            { $inc: { completedSteps: 1 }, $set: { state: 'written', claim: null, lastStop: null } },
          ),
        settleReleased(token, (row) => row.state === 'written' && row.completedSteps === totalSteps),
      );
    },

    async markFinishProgress(runId, planDigest, token, index, expected, next) {
      if (!isHolderArgs(runId, token, index) || !matches(planDigest, DIGEST)) return 'mismatch';
      if (!isProgress(expected) || !isProgress(next) || !isProgressStep(expected, next)) return 'mismatch';
      const moved = progressValue(next);
      return write(
        runId,
        () => update(finishing(runId, planDigest, token, index, expected), { $set: { finishProgress: moved } }),
        settleHeld(token, (row) => sameProgress(row.finishProgress, moved)),
      );
    },

    async completeImportRun(runId, planDigest, token, index, expected) {
      if (!isHolderArgs(runId, token, index) || !matches(planDigest, DIGEST)) return 'mismatch';
      if (!isProgress(expected) || expected.backlink !== 'done' || expected.search === 'pending' || expected.finalCheck !== 'pending') return 'mismatch';
      const completed = { ...progressValue(expected), finalCheck: 'done' as const };
      return write(
        runId,
        () =>
          update(finishing(runId, planDigest, token, index, expected), {
            $set: { finishProgress: completed, state: 'complete', claim: null, lastStop: null },
          }),
        settleReleased(token, (row) => row.state === 'complete' && sameProgress(row.finishProgress, completed)),
      );
    },

    async release(runId, token, index, stop) {
      if (!isHolderArgs(runId, token, index) || !(stop === 'keep' || stop === null || isStop(stop))) return 'mismatch';
      const stopped = stop === 'keep' || stop === null ? stop : stopValue(stop);
      return write(
        runId,
        () =>
          update(
            { ...held(runId, token, index), ...stepExists(stopped), ...stageFits(stopped) },
            { $set: stopped === 'keep' ? { claim: null } : { claim: null, lastStop: stopped } },
          ),
        settleReleased(token, (row) => stopped === 'keep' || sameStop(row.lastStop, stopped)),
      );
    },

    async recover(runId, planDigest, oldToken, index, stop) {
      if (!isHolderArgs(runId, oldToken, index) || !matches(planDigest, DIGEST) || !(stop === null || isStop(stop))) return 'mismatch';
      const stopped = stop === null ? null : stopValue(stop);
      return write(
        runId,
        () =>
          update({ ...held(runId, oldToken, index), planDigest, ...stepExists(stopped), ...stageFits(stopped) }, { $set: { claim: null, lastStop: stopped } }),
        settleReleased(oldToken, (row) => sameStop(row.lastStop, stopped)),
      );
    },

    async discard(runId, token, index) {
      if (!isHolderArgs(runId, token, index)) return 'mismatch';
      return write(
        runId,
        async () =>
          (
            await runs()
              .deleteOne({ ...held(runId, token, index), state: 'unstarted' }, WRITE)
              .exec()
          ).deletedCount === 1,
        (row) => {
          if (row === null) return 'ok';
          return row.claim?.token === token ? null : 'mismatch';
        },
      );
    },
  };
}

/** Confirms the two indexes that keep runs apart are there. It creates and drops nothing. */
export async function assertImportRunIndexes(crowi: Crowi): Promise<void> {
  let catalog: Parameters<typeof hasExpectedIndex>[0];
  try {
    catalog = await crowi.model('ImportRun').collection.listIndexes({ readPreference: 'primary' }).toArray();
  } catch (error) {
    // 26 NamespaceNotFound: no collection means no index.
    if (mongoErrorCode(error) !== 26) throw new ImportRunRepositoryError('storage-error');
    catalog = [];
  }
  if (!EXPECTED_INDEXES.every((expected) => hasExpectedIndex(catalog, expected))) throw new ImportRunRepositoryError('index-missing');
}

import type { Digest } from '@crowi/import-contract';

/**
 * The record of one data import run: which plan is being written, how far it got, and which process holds it.
 * The values are plain so that this port knows neither the Mongoose model nor the plan format.
 */

/** Lowercase 24 hex characters. */
export type ImportRunId = string;
/** `complete` is final: no write moves a run out of it. */
export type ImportRunState = 'unstarted' | 'writing' | 'written' | 'complete';
export type ImportFinishStage = 'backlink' | 'search' | 'final-check';
/** How far the finishing of a written run got. A row without it has every stage pending. */
export type ImportFinishProgress = Readonly<{
  backlink: 'pending' | 'done';
  search: 'pending' | 'rebuilt' | 'live-query' | 'not-applicable';
  finalCheck: 'pending' | 'done';
}>;
export const IMPORT_COUNT_KINDS = ['people', 'roles', 'memberships', 'pages', 'revisions', 'files'] as const;
export type ImportCountKind = (typeof IMPORT_COUNT_KINDS)[number];
/** Only the form is checked here, so the runner can add codes without changing what is stored. */
export type ImportStopCode = string;

export type ImportClaim = Readonly<{ active: true; token: string; host: string; pid: number; processStartedAt: string }>;
/** `stage` names a stop of the finishing; only a written run holds one, with a null `stepIndex`. */
export type ImportStop = Readonly<{ stepIndex: number | null; code: ImportStopCode; stage?: ImportFinishStage }>;
export type ImportRunSummary = Readonly<{
  prefix: string;
  adapter: Readonly<{ name: string; version: string }>;
  totalSteps: number;
  counts: Readonly<Record<ImportCountKind, number>>;
}>;
export type ImportRunRecord = Readonly<{
  runId: ImportRunId;
  sourceIdentityDigest: Digest;
  bundleDigest: Digest;
  planDigest: Digest;
  summary: ImportRunSummary;
  buildVersion: string;
  state: ImportRunState;
  completedSteps: number;
  claim: ImportClaim | null;
  lastStop: ImportStop | null;
  finishProgress?: ImportFinishProgress;
  createdAt: string;
  updatedAt: string;
}>;
export type NewImportRunRecord = Omit<ImportRunRecord, 'createdAt' | 'updatedAt' | 'finishProgress'>;

export type ImportRunRepositoryErrorCode = 'storage-error' | 'claim-lost' | 'run-invalid' | 'index-missing';

/** Carries only its code: no cause, no driver text and no row value can reach a report or a log through it. */
export class ImportRunRepositoryError extends Error {
  readonly code: ImportRunRepositoryErrorCode;

  constructor(code: ImportRunRepositoryErrorCode) {
    super(code);
    this.name = 'ImportRunRepositoryError';
    this.code = code;
  }
}

/**
 * Every write is a compare-and-set on one document. `mismatch` from a write that returned means nothing changed;
 * `mismatch` after a write that threw means the claim is no longer the caller's.
 */
export interface ImportRunRepository {
  list(): Promise<readonly ImportRunRecord[]>;
  read(runId: ImportRunId): Promise<ImportRunRecord | null>;
  readBySource(sourceIdentityDigest: Digest): Promise<ImportRunRecord | null>;
  readClaimed(): Promise<ImportRunRecord | null>;
  insert(record: NewImportRunRecord): Promise<'ok' | 'mismatch'>;
  claim(runId: ImportRunId, planDigest: Digest, expectedState: ImportRunState, expectedCompletedSteps: number, claim: ImportClaim): Promise<'ok' | 'mismatch'>;
  assertClaim(runId: ImportRunId, planDigest: Digest, token: string): Promise<ImportRunRecord>;
  markWriting(runId: ImportRunId, token: string, index: number): Promise<'ok' | 'mismatch'>;
  advance(runId: ImportRunId, token: string, index: number, totalSteps: number): Promise<'ok' | 'mismatch'>;
  finish(runId: ImportRunId, token: string, index: number, totalSteps: number, expectedState: 'unstarted' | 'writing'): Promise<'ok' | 'mismatch'>;
  /** Moves exactly one of the backlink and search stages of a written run, forward or back to pending. */
  markFinishProgress(
    runId: ImportRunId,
    planDigest: Digest,
    token: string,
    index: number,
    expected: ImportFinishProgress,
    next: ImportFinishProgress,
  ): Promise<'ok' | 'mismatch'>;
  /** Records the final check, moves the run to `complete` and gives the claim up, in one write. */
  completeImportRun(runId: ImportRunId, planDigest: Digest, token: string, index: number, expected: ImportFinishProgress): Promise<'ok' | 'mismatch'>;
  /** `'keep'` leaves the previous stop in place. */
  release(runId: ImportRunId, token: string, index: number, stop: ImportStop | null | 'keep'): Promise<'ok' | 'mismatch'>;
  /** Frees the claim of a process the operator confirmed has ended. */
  recover(runId: ImportRunId, planDigest: Digest, oldToken: string, index: number, stop: ImportStop | null): Promise<'ok' | 'mismatch'>;
  discard(runId: ImportRunId, token: string, index: number): Promise<'ok' | 'mismatch'>;
}

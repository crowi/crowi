import type { PageCreationWriteOutcome } from 'src/repository/import-page-creation-repository';
import type { ImportStepContext } from 'src/service/import/authority';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import type { PlannedRevisionAppend } from 'src/service/import/ordered-history';
import type { ImportStepCode } from 'src/service/import/people-roles';

/**
 * The narrow reads and writes of one later version of an imported Page. Every read is primary; every write takes the
 * live step context. DTOs hold plain values only: no ObjectId, document or driver error crosses the port.
 */

/** Where one planned version's row stands. A row that disagrees with the plan is not a state but a mismatch. */
export type ImportRevisionState = 'absent' | 'staged-unassigned' | 'staged-sequenced' | 'committed-unassigned' | 'committed-sequenced';

/** The Page's pointer and counter, the version its outbox names, and the row of the step's own version. */
export type ImportHistoryHead = {
  kind: 'observed';
  headIds: { revisionId: string; sequence: number };
  outboxRevisionId: string | null;
  target: ImportRevisionState;
};

/** `current` is the step the run is at, `completed` one it already counted done; neither carries rows the other reads. */
export type ImportHistoryObservation =
  | { kind: 'mismatch' | 'unavailable'; code: ImportStepCode }
  | (ImportHistoryHead & { table: 'current'; previous: ImportRevisionState })
  | (ImportHistoryHead & { table: 'completed'; latestCompleted: ImportRevisionState; nextInFlight: ImportRevisionState | null });

export interface ImportOrderedHistoryRepository {
  /** Identity of the store this adapter was built on; an authority only accepts the store it was opened for. */
  readonly storeIdentity: object;
  readEvidence(context: ImportStepContext, step: PlannedRevisionAppend): Promise<ImportHistoryObservation>;
  /** Save the version staged, invisible to every reader. */
  stage(context: ImportStepContext, step: PlannedRevisionAppend, prepared: PreparedImportedRevision): Promise<PageCreationWriteOutcome>;
  /** Move the Page's pointer from the previous version to this one. */
  movePointer(context: ImportStepContext, step: PlannedRevisionAppend): Promise<PageCreationWriteOutcome>;
  /** Remove this version's stage. */
  publishStage(context: ImportStepContext, step: PlannedRevisionAppend): Promise<PageCreationWriteOutcome>;
  /** Take the planned history number and put the entry in the Page's outbox. */
  allocateSequence(context: ImportStepContext, step: PlannedRevisionAppend): Promise<PageCreationWriteOutcome>;
  /** Write the number on the version and clear the outbox. */
  settleOutbox(context: ImportStepContext, step: PlannedRevisionAppend): Promise<PageCreationWriteOutcome>;
}

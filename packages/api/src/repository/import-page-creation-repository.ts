import type { ImportStepContext } from 'src/service/import/authority';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import type { PlannedPageCreation } from 'src/service/import/page-publication';
import type { ImportStepCode } from 'src/service/import/people-roles';

/**
 * The narrow reads and writes of an imported Page's creation. Every read is primary; every write takes the live step
 * context. DTOs hold plain values only: no ObjectId, document or driver error crosses the port.
 */

/** One stored row against the plan: missing, the planned one (with what distinguishes its states), or something else. */
export type PageCreationObservation<T = Record<never, never>> =
  | { kind: 'absent' }
  | ({ kind: 'own' } & T)
  | { kind: 'foreign' | 'corrupt'; code: ImportStepCode };

/** Where the seed's content sequence stands. `Q-1` to `Q-3` are the states of a published Page; `untracked` of a prepared one. */
export type PageCreationHistory = 'untracked' | 'Q-1' | 'Q-2' | 'Q-3' | 'other';

export type PageCreationEvidence = Readonly<{
  region: 'clear' | 'occupied';
  /** Whether the scope the plan fixed is still the one the path resolves to. */
  scope: 'match' | 'changed' | 'model-required' | 'unreadable';
  seed: PageCreationObservation<{ staged: boolean }>;
  page: PageCreationObservation<{ state: 'prepared' | 'published' }>;
  history: PageCreationHistory;
  operation: PageCreationObservation<{ state: 'pending' | 'succeeded'; invalidationAccepted: boolean }>;
  manifest: PageCreationObservation<{ state: 'writing' | 'complete' }>;
  grants: PageCreationObservation<{ complete: boolean }>;
  policy: PageCreationObservation;
  audit: PageCreationObservation;
}>;

export type PageCreationWriteOutcome = { kind: 'ok' } | { kind: 'conflict' | 'recovery-required'; code: ImportStepCode };

export type PageAccessVerification = { kind: 'verified' } | { kind: 'mismatch' | 'unavailable'; code: string };

export interface ImportPageCreationRepository {
  /** Identity of the store this adapter was built on; an authority only accepts the store it was opened for. */
  readonly storeIdentity: object;
  readEvidence(context: ImportStepContext, step: PlannedPageCreation): Promise<PageCreationEvidence>;
  /** Stage the seed (or take back its own) and insert the Page at its internal path. */
  prepare(context: ImportStepContext, step: PlannedPageCreation, prepared: PreparedImportedRevision): Promise<PageCreationWriteOutcome>;
  ensureOwnPolicy(context: ImportStepContext, step: PlannedPageCreation): Promise<PageCreationWriteOutcome>;
  publish(context: ImportStepContext, step: PlannedPageCreation): Promise<PageCreationWriteOutcome>;
  /** Release the seed's stage and number it, in that order. */
  settleSeed(context: ImportStepContext, step: PlannedPageCreation): Promise<PageCreationWriteOutcome>;
  verifyAccess(context: ImportStepContext, step: PlannedPageCreation, phase: 'before-publication' | 'published'): Promise<PageAccessVerification>;
  settleAudit(context: ImportStepContext, step: PlannedPageCreation): Promise<PageCreationWriteOutcome>;
}

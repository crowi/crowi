import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';

/**
 * The shapes the operation service, the Page transition module and their tests share. Types only, no
 * runtime code, so either side can import them without pulling in (or cycling with) the other.
 */

/** What a Page's authorization pointer resolves to now: the governing policy and the stable authorization path. */
export type PointerFinal = { effectiveAccessPolicyId: Types.ObjectId | null; authorizationPath: string | null };

/**
 * Resolve the pointer a Page should carry from its canonical path and the anchor topology at the moment
 * of asking. `unavailable` means nothing here can say: the caller must not guess, and must not write.
 */
export type PointerFinalResolver = (crowi: Crowi, page: { _id: Types.ObjectId; path: string }) => Promise<PointerFinal | { kind: 'unavailable' }>;

/** Append the audit row for an operation; idempotent on the operation id. The descriptor is the intent's own. */
export type AuditAppender = (crowi: Crowi, descriptor: unknown) => Promise<void>;

/** Publish an invalidation for a durable target. Acceptance, not delivery, is what the operation records. */
export type InvalidationPublisher = (crowi: Crowi, target: unknown) => Promise<void>;

export type DurableIntentEvidence =
  | { kind: 'applied-current' }
  | { kind: 'applied-superseded' }
  | { kind: 'prepared-only' }
  | { kind: 'absent' }
  | {
      kind: 'indeterminate';
      /** `external-key-write-uncertain`: an external-key command was issued and its outcome was never recorded. */
      code: 'missing-predecessor' | 'cyclic-predecessor' | 'corrupt-evidence' | 'external-key-write-uncertain';
    };

export type DurableIntentEvidenceInspector = (crowi: Crowi, operation: AuthorizationOperationDocument) => Promise<DurableIntentEvidence>;

/** Per-kind final values for a hierarchy operation: the path and status the Page ends at. */
export type HierarchyFinalResolver = (
  crowi: Crowi,
  page: { _id: Types.ObjectId; path: string },
) => Promise<{ path: string; status: string | null } | { kind: 'unavailable' }>;

/** The collaborators a resumer needs besides the database. Each has a fail-closed default. */
export interface AuthorizationOperationPorts {
  pointerFinalResolver: PointerFinalResolver;
  hierarchyFinalResolver: HierarchyFinalResolver;
  auditAppender: AuditAppender;
  invalidationPublisher: InvalidationPublisher;
}

/** The lease check every domain write is preceded by. `lease-lost` means the write must not be issued. */
export type LeaseRenewer = () => Promise<'ok' | 'lease-lost'>;

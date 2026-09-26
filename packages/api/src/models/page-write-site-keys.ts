/**
 * The keys of the Page write sites that reach the Page collection through a
 * sanctioned writer, and the update shape each key may issue. This module has
 * no imports on purpose: both the registry (`service/page-access/page-write-registry.ts`)
 * and the writer (`page-write-site.ts`) read the same data, and neither may
 * pull the other, or the models, into its import graph through here.
 */

/**
 * One key per file that writes the Page collection through `acquirePageWriteSite`.
 * The key names the file (relative to `packages/api/src`) and the symbol that owns the
 * terminal write; a file that shares one writer between two terminal writes
 * (`content-sequence.ts`, `clearPageAccessTransition` / `repairTerminalPageTransition`) has one key.
 */
export type PageWriteSiteKey =
  | 'service/page-access/page-transition.ts#setPageAccessTransition'
  | 'service/page-access/page-transition.ts#writePageUnderAccessTransition'
  | 'service/page-access/page-transition.ts#clearPageAccessTransition'
  | 'service/page-history/page-event-command.ts#runPageEventCommand:event'
  | 'service/page-history/page-event-command.ts#runPageEventCommand:noEvent'
  | 'service/page-history/materialize.ts#drainPendingHistoryEntry'
  | 'service/page-history/transition.ts#enterTransition'
  | 'service/page-history/content-sequence.ts#allocateContentSequence';

/** The operators a write may use and, per operator, the fields it may name. */
export interface PageWriteSiteProfile {
  readonly $set?: readonly string[];
  readonly $unset?: readonly string[];
  readonly $inc?: readonly string[];
}

/**
 * The exact update shape of every site. `satisfies` ties the table to the key
 * union, so adding a key without a profile (or the reverse) does not compile.
 */
export const PAGE_WRITE_SITE_PROFILES = {
  'service/page-access/page-transition.ts#setPageAccessTransition': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  'service/page-access/page-transition.ts#writePageUnderAccessTransition': {
    $set: ['effectiveAccessPolicyId', 'authorizationPath', 'status', 'path'],
  },
  'service/page-access/page-transition.ts#clearPageAccessTransition': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  'service/page-history/page-event-command.ts#runPageEventCommand:event': {
    $set: ['grant', 'grantedUsers', 'status', 'historyTransition', 'historySequence', 'pendingHistoryEntry'],
  },
  'service/page-history/page-event-command.ts#runPageEventCommand:noEvent': {
    $set: ['grant', 'grantedUsers', 'status', 'historyTransition'],
  },
  'service/page-history/materialize.ts#drainPendingHistoryEntry': {
    $unset: ['pendingHistoryEntry'],
  },
  'service/page-history/transition.ts#enterTransition': {
    $set: ['path', 'status', 'historyTransition'],
    $inc: ['collabLifecycleVersion'],
  },
  'service/page-history/content-sequence.ts#allocateContentSequence': {
    $set: ['historySequence', 'historyTracking', 'pendingHistoryEntry'],
  },
} as const satisfies Record<PageWriteSiteKey, PageWriteSiteProfile>;

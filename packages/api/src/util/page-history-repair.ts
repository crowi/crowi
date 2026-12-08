import type Crowi from 'src/crowi';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { resumeJointHierarchyChild } from 'src/service/page-access/joint-hierarchy';
import { resumeRenameCommand } from 'src/service/page-history/commands/rename';
import { resumeSubtreeMemberCommand, settleSubtreeRootAfterMember } from 'src/service/page-history/commands/subtree-rename';
import { resumeRestoreCommand } from 'src/service/page-history/commands/restore';
import { resumeTrashCommand } from 'src/service/page-history/commands/trash';
import {
  JOINT_CHILD_COMMANDS,
  type StrandedTransitionResumer,
  type StrandedTransitionScanResult,
  type StrandedTransitionInspector,
  type StrandedTransitionTerminalHook,
  resumeStrandedTransitions,
} from 'src/service/page-history/operation';
import { redactErrorReason, repairPendingEntries, scanUnsequencedRevisions } from 'src/service/page-history/repair';

/**
 * Re-exported so `@crowi/admin-cli`'s `page-history repair` command (which
 * `require()`s this compiled module at runtime — see
 * `commands/page-history-repair.ts`'s `loadApi()`) can apply the same AC-8b
 * redaction to the two error paths that escape every service-level per-page
 * `try`/`catch` inside `repairPendingEntries`/`scanUnsequencedRevisions`:
 * Crowi initialization failure and a structural failure inside
 * {@link runPageHistoryRepair} itself.
 */
export { redactErrorReason };

/**
 * RFC-0021 §6.4/§13.2a (`feature-page-history-phase1-model`, Phase 1) — the
 * operator entry point `service/page-history/repair.ts`'s implementation
 * map calls for ("運用者が起動できる入口も用意する"). `repairPendingEntries` /
 * `scanUnsequencedRevisions` themselves stay boot-hook-free and scheduler-
 * free (the spec's flow section: "テストが唯一の実行者であり、それが意図した状態である" —
 * Phase 1 ships no writer, so in normal operation there is nothing for
 * either scan to find); this module is only the thin, explicitly-invoked
 * wrapper an operator runs by hand via `crowi-admin page-history repair`
 * (`@crowi/admin-cli`'s `commands/page-history-repair.ts`), mirroring
 * `runWatcherBackfill`'s (`util/watcher-backfill.ts`) role for that
 * command.
 *
 * `--outbox` (default) and `--scan` are independent flags, not a single
 * "repair everything" default, because they carry very different blast
 * radii: outbox repair (`repairPendingEntries`) only ever finishes work a
 * crashed writer already started (Phase 1 has none, so it is a safe no-op
 * to always run) — the unsequenced-Revision scan
 * (`scanUnsequencedRevisions`) would, in Phase 1, mass-assign a sequence to
 * EVERY Revision on EVERY `ready` Page, because no writer populates
 * `historySequence` yet. That is Phase 2's real backfill migration's job
 * (RFC §13.2), not something this operator tool should do implicitly.
 *
 * `--scan` also puts back to `ready` the Pages a stale document save demoted
 * to `untracked` while they held sequenced history, and reports them as
 * `restored`.
 *
 * The `repaired`/`blocked`/`failed` detail arrays (codex review attempt 3,
 * AC-7/8: "operator report truncated" — a prior version reduced these to
 * counts only) are preserved here in full, with every id serialized to a
 * string, so the CLI wrapper (`formatRepairReport`,
 * `@crowi/admin-cli/commands/page-history-repair.ts`) can print exactly
 * which Page/Revision needs attention instead of only how many. Every
 * `{page, revision, sequence, reason}` field `service/page-history/repair.ts`
 * itself reports (codex review attempt 3, AC-7/8: "detail arrays do not
 * preserve the required {page, revision, sequence, reason} information
 * end-to-end") is threaded through here unchanged — `repaired.reason`,
 * `blocked.revisionId`, and `failed.revisionId`/`failed.sequence` are not
 * dropped on the way from the service's `ObjectId`-typed result to this
 * string-serialized summary.
 */
export interface PageHistoryRepairSummary {
  outbox?: {
    scannedPages: number;
    repairedPageIds: string[];
    failed: { pageId: string; revisionId?: string; sequence?: number; reason: string }[];
    lastPageId: string | null;
  };
  unsequencedRevisions?: {
    scannedPages: number;
    restored: { pageId: string; restoredSequence: number; trackingStartedAt: string; reason: string }[];
    repaired: { pageId: string; revisionId: string; assignedSequence: number; reason: string }[];
    blocked: { pageId: string; revisionId?: string; duplicateSequence: number; reason: string }[];
    failed: { pageId: string; revisionId?: string; sequence?: number; reason: string }[];
    lastPageId: string | null;
  };
  transitions?: StrandedTransitionScanResult;
}

export interface RunPageHistoryRepairOptions {
  outbox?: boolean;
  scan?: boolean;
  /** RFC-0021 Phase 2c-2a — sweep the path-move operations that never reached a terminal result. Off by default, like the other non-outbox scans. */
  transitions?: boolean;
  /** Bounds Pages loaded per round-trip for whichever scan(s) run — threaded to `repair.ts`'s `RepairScanOptions`. */
  batchSize?: number;
  /** Resume a previous (possibly interrupted) run — only Pages with `_id > resumeAfterId` are visited, for whichever scan(s) run. */
  resumeAfterId?: string;
  /**
   * Resume cursor for the transition sweep. Separate from `resumeAfterId`
   * because that one indexes Pages and this one indexes operations — one cursor
   * for two collections would resume whichever scan ran second at a meaningless
   * offset.
   */
  resumeAfterOperationId?: string;
  /** Grace window before the transition sweep may turn an unentered operation into terminal failure. */
  minAgeMs?: number;
  /** Lets the sweep finish a transition its operation still holds. Without it, those are reported, never silently left as landed. */
  resumeCommand?: StrandedTransitionResumer;
  /** Hands a joint path operation's child to its parent (defaults to the shared administrator dispatcher). */
  resumeJointChild?: StrandedTransitionInspector;
}

/**
 * Which command finishes a stalled transition, keyed by the `kind` the entering
 * CAS recorded on the page.
 *
 * This layer owns the table because it is the one place that may import the
 * command services: they import the operation service, so the sweep itself
 * cannot reach back for them. A `kind` with no entry is reported rather than
 * guessed at — the sweep never invents a way to finish a command it does not
 * know.
 */
type RepairCommandHandler = {
  inspect?: (crowi: Crowi, operation: Parameters<StrandedTransitionInspector>[0]) => ReturnType<StrandedTransitionInspector>;
  resume?: (crowi: Crowi, operation: Parameters<StrandedTransitionResumer>[0]) => ReturnType<StrandedTransitionResumer>;
  onTerminal?: (crowi: Crowi, operation: Parameters<StrandedTransitionTerminalHook>[0]) => ReturnType<StrandedTransitionTerminalHook>;
};

/**
 * RFC-0026 J-3: a joint path operation's child is handed to its parent before its Page, its event or its own result
 * are looked at — the parent's coordinator finishes the move, the stub cleanup and every collection's cleanup of a
 * hard delete, and only its finalizer ends the children. A child whose parent is missing or not a path operation is
 * reported, never finished here.
 */
const resumeJointChild =
  (crowi: Crowi): StrandedTransitionInspector =>
  async (operation) =>
    resumeJointHierarchyChild(crowi, operation, createAdminAuthorizationDispatcher(crowi));

const REPAIR_COMMANDS: Partial<Record<string, RepairCommandHandler>> = {
  rename: { resume: resumeRenameCommand },
  subtree_rename: {
    inspect: async (crowi, operation) =>
      (await settleSubtreeRootAfterMember(crowi, operation))
        ? { action: 'completed', reason: 'subtree-root-settled' }
        : { action: 'blocked', reason: 'subtree-root-members-incomplete' },
  },
  subtree_rename_member: {
    resume: resumeSubtreeMemberCommand,
    onTerminal: async (crowi, operation) => {
      await settleSubtreeRootAfterMember(crowi, operation);
    },
  },
  trash: { resume: resumeTrashCommand },
  restore: { resume: resumeRestoreCommand },
  // Every joint child (the move, its subtree root and members, the hard delete and each stub cleanup) is the parent's.
  ...Object.fromEntries(
    JOINT_CHILD_COMMANDS.map((command) => [
      command,
      { inspect: (crowi: Crowi, operation) => resumeJointChild(crowi)(operation) } satisfies RepairCommandHandler,
    ]),
  ),
};

const defaultInspectOperation =
  (crowi: Crowi): StrandedTransitionInspector =>
  async (operation) =>
    REPAIR_COMMANDS[operation.command]?.inspect?.(crowi, operation) ?? null;

const defaultResumeCommand =
  (crowi: Crowi): StrandedTransitionResumer =>
  async (operation) => {
    // A joint child is never resumed as a command of its own.
    if (operation.parentAuthorizationOperationId != null) return 'blocked';
    const resume = REPAIR_COMMANDS[operation.command]?.resume;
    return resume == null ? 'blocked' : resume(crowi, operation);
  };

const defaultTerminalHook =
  (crowi: Crowi): StrandedTransitionTerminalHook =>
  async (operation) => {
    await REPAIR_COMMANDS[operation.command]?.onTerminal?.(crowi, operation);
  };

export async function runPageHistoryRepair(crowi: Crowi, opts: RunPageHistoryRepairOptions = {}): Promise<PageHistoryRepairSummary> {
  // No flag given -> outbox repair only (the always-safe default).
  const runOutbox = opts.outbox === true || (opts.scan !== true && opts.transitions !== true);
  const runScan = opts.scan === true;
  const runTransitions = opts.transitions === true;
  const scanOptions = { batchSize: opts.batchSize, resumeAfterId: opts.resumeAfterId };

  const summary: PageHistoryRepairSummary = {};

  if (runOutbox) {
    summary.outbox = await repairPendingEntries(crowi, scanOptions);
  }

  if (runScan) {
    const result = await scanUnsequencedRevisions(crowi, scanOptions);
    summary.unsequencedRevisions = {
      scannedPages: result.scannedPages,
      restored: result.restored.map((r) => ({
        pageId: String(r.pageId),
        restoredSequence: r.restoredSequence,
        trackingStartedAt: r.trackingStartedAt.toISOString(),
        reason: r.reason,
      })),
      repaired: result.repaired.map((r) => ({
        pageId: String(r.pageId),
        revisionId: String(r.revisionId),
        assignedSequence: r.assignedSequence,
        reason: r.reason,
      })),
      blocked: result.blocked.map((b) => ({
        pageId: String(b.pageId),
        revisionId: b.revisionId != null ? String(b.revisionId) : undefined,
        duplicateSequence: b.duplicateSequence,
        reason: b.reason,
      })),
      failed: result.failed,
      lastPageId: result.lastPageId,
    };
  }

  if (runTransitions) {
    summary.transitions = await resumeStrandedTransitions(crowi, {
      batchSize: opts.batchSize,
      resumeAfterOperationId: opts.resumeAfterOperationId,
      inspectOperation: defaultInspectOperation(crowi),
      resumeJointChild: opts.resumeJointChild ?? resumeJointChild(crowi),
      resumeCommand: opts.resumeCommand ?? defaultResumeCommand(crowi),
      onTerminalResult: defaultTerminalHook(crowi),
      minAgeMs: opts.minAgeMs,
    });
  }

  return summary;
}

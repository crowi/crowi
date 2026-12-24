import type { MovePreview } from '@crowi/api-contract';
import type { Command } from 'commander';

import { CliError, EXIT } from './http';
import { newIdempotencyKey } from './idempotency';
import { info, type OutputOptions, render } from './output';

/**
 * The shared pieces of `crowi mv` and `crowi rm` for page-level permissions (RFC-0026 E-5): the preview, the
 * confirmations an execute carries, the Idempotency-Key printed before the request is sent, and a pending answer —
 * which is not a success, and says how to continue.
 */

export interface HierarchyFlags {
  preview?: boolean;
  previewToken?: string;
  strategy?: string;
  confirmScopeChange?: string;
  confirmDestructive?: string;
  confirmationReason?: string;
  idempotencyKey?: string;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const STRATEGIES = ['adopt-destination', 'keep-original'] as const;
const DESTRUCTIVE_REASONS = ['no-actionable-manager', 'predecessor-unreadable', 'root-everyone-lowered'] as const;

/** Add the review and confirmation flags. `withStrategy` only for a move. */
export function addHierarchyOptions(command: Command, withStrategy: boolean): Command {
  command
    .option('--preview', 'only show what the operation would do (nothing is changed), with the token and confirmations it needs')
    .option('--preview-token <token>', 'the previewToken a --preview printed')
    .option('--confirm-scope-change <digest>', 'confirm the permission change a --preview reported (its scopeEffect digest)')
    .option('--confirm-destructive <digest>', 'confirm the destructive change a --preview reported (its destructive digest)')
    .option('--confirmation-reason <reason>', `the reason the destructive confirmation names (${DESTRUCTIVE_REASONS.join(' | ')})`)
    .option('--idempotency-key <key>', 'send with this Idempotency-Key (the same key and arguments continue a pending operation)');
  if (withStrategy) command.option('--strategy <strategy>', `how a move into another permission scope treats the pages (${STRATEGIES.join(' | ')})`);
  return command;
}

/** The execute fields the flags carry, validated. A changed value is a different request: send it with a new key. */
export function confirmationFieldsOf(flags: HierarchyFlags): Record<string, unknown> {
  if (flags.strategy !== undefined && !(STRATEGIES as readonly string[]).includes(flags.strategy)) {
    throw new CliError(`--strategy must be one of: ${STRATEGIES.join(', ')}`, { exitCode: EXIT.INVALID });
  }
  if (flags.confirmationReason !== undefined && !(DESTRUCTIVE_REASONS as readonly string[]).includes(flags.confirmationReason)) {
    throw new CliError(`--confirmation-reason must be one of: ${DESTRUCTIVE_REASONS.join(', ')}`, { exitCode: EXIT.INVALID });
  }
  if ((flags.confirmDestructive === undefined) !== (flags.confirmationReason === undefined)) {
    throw new CliError('--confirm-destructive and --confirmation-reason go together', { exitCode: EXIT.INVALID });
  }
  return {
    ...(flags.previewToken !== undefined ? { previewToken: flags.previewToken } : {}),
    ...(flags.strategy !== undefined ? { strategy: flags.strategy } : {}),
    ...(flags.confirmScopeChange !== undefined ? { scopeConfirmationDigest: flags.confirmScopeChange } : {}),
    ...(flags.confirmDestructive !== undefined
      ? { confirmDestructive: true, confirmationDigest: flags.confirmDestructive, confirmationReason: flags.confirmationReason }
      : {}),
  };
}

/** The key this invocation sends: the one given, or a new one — printed to stderr before anything is sent. */
export function idempotencyKeyFor(flags: HierarchyFlags, globals: OutputOptions): string {
  if (flags.idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(flags.idempotencyKey)) {
    throw new CliError('--idempotency-key must be 16-128 URL-safe characters', { exitCode: EXIT.INVALID });
  }
  const key = flags.idempotencyKey ?? newIdempotencyKey();
  if (flags.idempotencyKey === undefined) info(`Idempotency-Key: ${key}`, globals);
  return key;
}

/**
 * Rethrow a refused execute. The API answers PREVIEW_STALE both for a token that no longer matches and for one that
 * was never sent; to someone who has not previewed anything "stale" says nothing about what to do, so name the step.
 */
export function rethrowMissingPreviewHint(err: unknown, flags: HierarchyFlags): never {
  if (err instanceof CliError && err.apiCode === 'PREVIEW_STALE' && flags.previewToken === undefined) {
    throw new CliError(
      'this wiki asks you to review the operation before it runs. Run the same command with --preview first, then again with every flag it prints (--preview-token and any confirmations).',
      { exitCode: err.exitCode, apiCode: err.apiCode, status: err.status, rawBody: err.rawBody },
    );
  }
  throw err;
}

/** Print a preview: what it changes as far as the caller can see, and the flags an execute needs. */
export function renderPreview(preview: MovePreview, globals: OutputOptions): void {
  render(
    preview,
    () => {
      const lines = [`mode: ${preview.mode}`, `same scope: ${preview.sameScope ? 'yes' : 'no'}`, `pages: ${preview.visiblePageCount}`];
      for (const effect of preview.effects) if (effect.visiblePageCount > 0) lines.push(`${effect.kind}: ${effect.visiblePageCount}`);
      if (preview.allowedStrategies.length > 0) {
        lines.push(
          `strategies: ${preview.allowedStrategies.map((entry) => `${entry.strategy}${entry.allowed ? '' : ` (unavailable: ${entry.reason})`}`).join(', ')}`,
        );
      }
      if (!preview.canExecute) lines.push('cannot execute yet: choose a --strategy and preview again');
      if (preview.previewToken) lines.push(`--preview-token ${preview.previewToken}`);
      if (preview.confirmation.scopeEffect) lines.push(`--confirm-scope-change ${preview.confirmation.scopeEffect.digest}`);
      if (preview.confirmation.destructive) {
        lines.push(`--confirm-destructive ${preview.confirmation.destructive.digest} --confirmation-reason ${preview.confirmation.destructive.reason}`);
      }
      return lines.join('\n');
    },
    globals,
  );
}

/** A 202 body. */
export interface PendingAnswer {
  outcome: 'pending';
  operationId: string;
}

export const isPending = (body: unknown): body is PendingAnswer =>
  typeof body === 'object' && body !== null && (body as { outcome?: unknown }).outcome === 'pending';

/** Report a pending operation and end the command unsuccessfully: it did not finish. */
export function reportPending(body: { operationId: string }, idempotencyKey: string, globals: OutputOptions): never {
  render(
    { outcome: 'pending', operationId: body.operationId, idempotencyKey },
    () =>
      `Accepted but not finished (operation ${body.operationId}).\n  Continue: run the same command again with --idempotency-key ${idempotencyKey}\n  Or ask an administrator to run the repair.`,
    globals,
  );
  throw new CliError(`operation pending (operation ${body.operationId})`, { exitCode: EXIT.GENERAL });
}

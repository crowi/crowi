import type { MovePreview } from '@crowi/api-contract';
import type { Command } from 'commander';

import {
  addHierarchyOptions,
  confirmationFieldsOf,
  type HierarchyFlags,
  idempotencyKeyFor,
  isPending,
  type PendingAnswer,
  renderPreview,
  reportPending,
  rethrowMissingPreviewHint,
} from '../lib/hierarchy';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { info, render } from '../lib/output';
import { normalisePath } from '../lib/page-ref';
import { fetchCurrentPage } from '../lib/page-write';
import { requireProfile } from './_shared';

/** Lenient `DELETE /api/pages` response — the deleted/trashed page. */
interface DeletePageResponse {
  page?: { _id?: string; path?: string };
}

/**
 * The `DELETE /api/pages` request body (DeletePageRequestSchema, inline in
 * contracts/page.ts and therefore not exported). The shape is trivial and
 * `page_id` is sourced from a just-fetched page, so it is built directly here
 * rather than pulling zod into the CLI just to re-validate a server-sourced
 * id.
 */
interface DeletePageBody {
  page_id: string;
  revision_id?: string;
  completely?: boolean;
  [confirmation: string]: unknown;
}

/**
 * Whether a thrown error is specifically the `PAGE_REVISION_ERROR` (409)
 * optimistic-lock conflict from `DELETE /pages` — the only 409 `--force`
 * retries. `DELETE /pages` can also 409 with `PAGE_TRANSITION_IN_PROGRESS`
 * or `IDEMPOTENCY_KEY_CONFLICT`; treating every 409 as a revision conflict
 * (as the shared `isRevisionConflict` in `page-write.ts` does for `PUT`)
 * would make `--force` re-fetch on those too, and a plain re-fetch of a page
 * mid transition 404s — which this command already reports as "already
 * gone", i.e. success, when the page has in fact NOT been deleted.
 */
function isPageRevisionError(err: unknown): boolean {
  return err instanceof CliError && err.apiCode === 'PAGE_REVISION_ERROR';
}

/**
 * `crowi rm <path>` — delete a page via `DELETE /api/pages`
 * (`pages:write`). Soft-deletes to the trash by default (recoverable with
 * `crowi` restore); `--completely` hard-deletes irreversibly.
 *
 * The page's current `revision_id` is fetched first and sent for the
 * optimistic-lock check; a `PAGE_REVISION_ERROR` 409 means the page changed
 * since it was read and the delete ABORTS unless `--force` is given
 * (re-fetch + retry with the same Idempotency-Key). Any other 409
 * (`PAGE_TRANSITION_IN_PROGRESS`, `IDEMPOTENCY_KEY_CONFLICT`) propagates as
 * an error regardless of `--force` — see {@link isPageRevisionError}.
 *
 * Under page-level permissions a move to the trash is previewed first (`--preview`, which changes nothing) and executed
 * with the token and confirmations the preview printed. `--force` re-fetches the revision only: it never stands in for
 * a confirmation. A hard delete has no preview; its Idempotency-Key is optional. An answer that is accepted but not
 * finished is not a success: the same command with the printed `--idempotency-key` continues it.
 */
export function registerRm(program: Command): void {
  addHierarchyOptions(
    program
      .command('rm <path>')
      .description('Delete a page (soft-delete to trash by default; --completely to purge)')
      .option('--completely', 'permanently delete instead of moving to trash')
      .option('--force', 'on a revision conflict, re-fetch and delete instead of aborting (only a revision conflict is retried)'),
    false,
  ).action(async (path: string, options: { completely?: boolean; force?: boolean } & HierarchyFlags, command: Command) => {
    const { profile, globals } = requireProfile(command);
    const confirmation = confirmationFieldsOf(options);
    if (options.preview && options.completely) {
      throw new CliError('--preview previews a move to the trash; a permanent delete has no preview', { exitCode: EXIT.INVALID });
    }

    const current = await fetchCurrentPage(profile, path);
    if (current === null || current.pageId === undefined) {
      throw new CliError(`page ${normalisePath(path)} not found`, { exitCode: EXIT.NOT_FOUND });
    }

    if (options.preview) {
      const preview = await authedFetch<MovePreview>(profile, 'POST', '/pages/trash-preview', { json: { page_id: current.pageId } });
      renderPreview(preview, globals);
      return;
    }

    // One key for the whole invocation, including the --force retry: the
    // server's soft-delete fingerprint is `{ page_id, completely }` (no
    // `revision_id`), so a retry with a fresher revision is still the same
    // logical operation and must reuse the key, not mint a new one.
    const idempotencyKey = idempotencyKeyFor(options, globals);

    const deletePage = async (pageId: string, revisionId?: string): Promise<DeletePageResponse> => {
      const body: DeletePageBody = {
        page_id: pageId,
        revision_id: revisionId,
        completely: options.completely === true,
        ...(options.completely ? {} : confirmation),
      };
      const result = await authedFetch<DeletePageResponse | PendingAnswer>(profile, 'DELETE', '/pages', {
        json: body,
        headers: { 'idempotency-key': idempotencyKey },
      }).catch((err: unknown) => rethrowMissingPreviewHint(err, options));
      if (isPending(result)) reportPending(result, idempotencyKey, globals);
      return result;
    };

    try {
      const result = await deletePage(current.pageId, current.revisionId);
      const verb = options.completely ? 'Permanently deleted' : 'Moved to trash';
      render(
        { path: current.path ?? normalisePath(path), trashPath: result.page?.path, completely: options.completely === true },
        () => `${verb} ${current.path ?? normalisePath(path)}`,
        globals,
      );
    } catch (err) {
      if (!isPageRevisionError(err)) {
        throw err;
      }
      if (!options.force) {
        throw new CliError(`revision conflict: ${normalisePath(path)} changed on the server since it was read. Re-run with --force to delete anyway.`, {
          exitCode: EXIT.CONFLICT,
        });
      }
      info('Revision conflict — re-fetching latest revision and deleting (--force)…', globals);
      const latest = await fetchCurrentPage(profile, path);
      if (latest === null || latest.pageId === undefined) {
        // Already gone — treat as success (idempotent delete).
        render({ path: normalisePath(path), alreadyGone: true }, () => `${normalisePath(path)} is already gone.`, globals);
        return;
      }
      const result = await deletePage(latest.pageId, latest.revisionId);
      const verb = options.completely ? 'Permanently deleted' : 'Moved to trash';
      render(
        { path: latest.path ?? normalisePath(path), trashPath: result.page?.path, completely: options.completely === true },
        () => `${verb} ${latest.path ?? normalisePath(path)} (forced)`,
        globals,
      );
    }
  });
}

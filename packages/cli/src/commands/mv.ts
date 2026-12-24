import { type MovePreview, RenamePageRequestSchema, RenameSubtreeRequestSchema } from '@crowi/api-contract';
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
import { isObjectId, normalisePath } from '../lib/page-ref';
import { fetchCurrentPage } from '../lib/page-write';
import { requireProfile, rethrowNewerEndpointHint } from './_shared';

/** Lenient `POST /api/pages/rename` response (RenamePageResponseSchema). */
interface RenamePageResponse {
  page?: { _id?: string; path?: string };
  renamed_count?: number;
}

/** Lenient `POST /api/pages/rename-subtree` response. */
interface RenameSubtreeResponse {
  renamed_count?: number;
}

/**
 * `crowi mv <old> <new>` — move/rename a page (and optionally its subtree)
 * via `POST /api/pages/rename` (`pages:write`).
 *
 * The source may be a `<path-or-id>`. When it resolves to a real page
 * document the single-page rename endpoint is used (with `--recursive` to
 * carry the descendant subtree along). When the source is a *path* that has
 * no page document of its own (a portal-less folder) the rename-subtree
 * endpoint is used instead, keyed on the path.
 *
 * `--no-redirect` suppresses the leave-behind redirect (a redirect is left
 * by default so existing links keep working).
 *
 * Under page-level permissions a move is previewed first (`--preview`, which changes nothing) and executed with the
 * token, strategy and confirmations the preview printed. The preview is sent exactly the redirect choice the execute
 * sends; changing any of it makes a new request (and a new key). An answer that is accepted but not finished is not a
 * success: the same command with the printed `--idempotency-key` continues it.
 */
export function registerMv(program: Command): void {
  addHierarchyOptions(
    program
      .command('mv <old> <new>')
      .description('Move/rename a page (or a portal-less folder) to a new path')
      .option('--no-redirect', 'do not leave a redirect at the old path')
      .option('--recursive', 'also move the descendant subtree (single-page rename only)'),
    true,
  ).action(async (oldRef: string, newPath: string, options: { redirect?: boolean; recursive?: boolean } & HierarchyFlags, command: Command) => {
    const { profile, globals } = requireProfile(command);

    const destination = normalisePath(newPath);
    // commander sets `redirect` to false when --no-redirect is passed; a
    // redirect is left by default.
    const createRedirect = options.redirect !== false;
    const confirmation = confirmationFieldsOf(options);

    const current = await fetchCurrentPage(profile, oldRef);

    if (options.preview) {
      const body =
        current !== null && current.pageId !== undefined
          ? {
              page_id: current.pageId,
              new_path: destination,
              include_descendants: options.recursive === true,
              create_redirect: createRedirect,
              ...pickStrategy(options),
            }
          : isObjectId(oldRef)
            ? null
            : { old_path: normalisePath(oldRef), new_path: destination, create_redirect: createRedirect, ...pickStrategy(options) };
      if (body === null) throw new CliError(`page ${oldRef} not found`, { exitCode: EXIT.NOT_FOUND });
      const preview = await authedFetch<MovePreview>(profile, 'POST', '/pages/move-preview', { json: body }).catch((err: unknown) =>
        rethrowNewerEndpointHint(err, 'mv --preview'),
      );
      renderPreview(preview, globals);
      return;
    }

    // One key for the whole invocation: only one of the two rename routes
    // below is ever called, and a 401 retry inside `authedFetch` reuses
    // `opts` (and therefore this same key) automatically. It is printed
    // before the request goes out, so a lost answer can still be continued.
    const idempotencyKey = idempotencyKeyFor(options, globals);

    // The source resolves to a real page document → single-page rename
    // (optionally carrying the subtree with --recursive).
    if (current !== null && current.pageId !== undefined) {
      const parsed = RenamePageRequestSchema.safeParse({
        page_id: current.pageId,
        new_path: destination,
        revision_id: current.revisionId,
        create_redirect: createRedirect,
        include_descendants: options.recursive === true,
        ...confirmation,
      });
      if (!parsed.success) {
        throw new CliError(`invalid rename: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
      }

      const result = await authedFetch<RenamePageResponse | PendingAnswer>(profile, 'POST', '/pages/rename', {
        json: parsed.data,
        headers: { 'idempotency-key': idempotencyKey },
      }).catch((err: unknown) => rethrowMissingPreviewHint(err, options));
      if (isPending(result)) reportPending(result, idempotencyKey, globals);
      render(
        { from: current.path, to: result.page?.path ?? destination, renamedCount: result.renamed_count },
        () =>
          `Moved ${current.path ?? oldRef} → ${result.page?.path ?? destination}${result.renamed_count && result.renamed_count > 1 ? ` (${result.renamed_count} pages)` : ''}`,
        globals,
      );
      return;
    }

    // No page document. If the source was given as a bare ObjectId we have
    // nothing to fall back to; otherwise treat it as a portal-less folder
    // and use the path-keyed subtree rename.
    if (isObjectId(oldRef)) {
      throw new CliError(`page ${oldRef} not found`, { exitCode: EXIT.NOT_FOUND });
    }

    info(`${normalisePath(oldRef)} has no page of its own — moving it as a folder (subtree)…`, globals);
    const parsed = RenameSubtreeRequestSchema.safeParse({
      old_path: normalisePath(oldRef),
      new_path: destination,
      create_redirect: createRedirect,
      ...confirmation,
    });
    if (!parsed.success) {
      throw new CliError(`invalid rename: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
    }

    // `POST /pages/rename-subtree` is above the v2 floor: an older instance
    // may lack the route entirely. A 404 there is ambiguous, so degrade it
    // to a clear "needs a newer Crowi" hint rather than a bare not-found.
    const result = await authedFetch<RenameSubtreeResponse | PendingAnswer>(profile, 'POST', '/pages/rename-subtree', {
      json: parsed.data,
      headers: { 'idempotency-key': idempotencyKey },
    })
      .catch((err: unknown) => rethrowNewerEndpointHint(err, 'mv (folder/subtree)'))
      .catch((err: unknown) => rethrowMissingPreviewHint(err, options));
    if (isPending(result)) reportPending(result, idempotencyKey, globals);
    if ((result.renamed_count ?? 0) === 0) {
      throw new CliError(`nothing found at ${normalisePath(oldRef)} to move`, { exitCode: EXIT.NOT_FOUND });
    }
    render(
      { from: normalisePath(oldRef), to: destination, renamedCount: result.renamed_count },
      () => `Moved ${normalisePath(oldRef)} → ${destination} (${result.renamed_count} pages)`,
      globals,
    );
  });
}

/** The strategy a preview is asked about, when one was given. */
const pickStrategy = (options: HierarchyFlags): { strategy?: string } => (options.strategy !== undefined ? { strategy: options.strategy } : {});

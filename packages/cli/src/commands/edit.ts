import type { Command } from 'commander';

import { editInEditor, resolveEditor } from '../lib/editor';
import { CliError, EXIT } from '../lib/http';
import { info, render } from '../lib/output';
import { normalisePath } from '../lib/page-ref';
import { fetchCurrentPage, isRevisionConflict, postPage, putPage } from '../lib/page-write';
import { reportCreateOutcome } from './create';
import { requireProfile } from './_shared';

/**
 * `crowi edit <path>` — interactively edit a page in `$EDITOR`.
 *
 * Flow:
 *   1. GET the page (capturing body + revision_id). A 404 means the target
 *      does not exist yet → start from an empty buffer and create-on-save.
 *   2. Open the body in `$EDITOR` (or `--editor` / `$VISUAL`).
 *   3. On editor exit: if the content is unchanged, no-op. Otherwise an
 *      existing page is saved with `PUT` + its `revision_id` (optimistic
 *      lock); a new page is saved with `POST`.
 *
 * On a 409 conflict (the page moved on the server while editing) the save
 * ABORTS by default with a clear message; `--force` re-fetches the current
 * revision and overwrites. Never silently clobbers.
 */
export function registerEdit(program: Command): void {
  program
    .command('edit <path>')
    .description('Edit a page interactively in $EDITOR (creates it if missing)')
    .option('--editor <bin>', 'editor to open (overrides $VISUAL / $EDITOR)')
    .option('--force', 'on a revision conflict, re-fetch and overwrite instead of aborting')
    .action(async (path: string, options: { editor?: string; force?: boolean }, command: Command) => {
      const { profile, globals } = requireProfile(command);

      const current = await fetchCurrentPage(profile, path);
      const original = current?.body ?? '';
      const isNew = current === null || current.pageId === undefined;

      if (isNew) {
        info(`Page ${normalisePath(path)} does not exist — it will be created on save.`, globals);
      }

      // RFC-0020 §E table — the temp file's extension matches the page's
      // CURRENT kind (a new page has none yet, so it defaults to markdown)
      // so the editor's syntax highlighting matches the body. Never sent
      // back as `--type`: `edit` always keeps whatever kind the page
      // already has (or, for a new page, whatever the server defaults a
      // create to).
      const extension = current?.contentType === 'artifact' ? 'html' : 'md';
      const edited = await editInEditor(original, resolveEditor(options.editor), extension);

      if (edited === original) {
        render({ path: current?.path ?? normalisePath(path), changed: false }, () => 'No changes — page left untouched.', globals);
        return;
      }

      // New page (create-on-save). An empty buffer aborts so an accidental
      // open never creates a blank page.
      if (isNew) {
        if (edited.trim() === '') {
          throw new CliError('empty body — page not created', { exitCode: EXIT.INVALID });
        }
        // A pending creation keeps the staged body on the server: resuming it never reopens the editor or resends it.
        reportCreateOutcome(await postPage(profile, { path: normalisePath(path), body: edited }), normalisePath(path), globals);
        return;
      }

      // Existing page: PUT with the revision_id read in step 1.
      const pageId = current?.pageId;
      if (pageId === undefined) {
        throw new CliError(`page ${normalisePath(path)} has no id — cannot update`, { exitCode: EXIT.GENERAL });
      }

      try {
        const result = await putPage(profile, { pageId, body: edited, revisionId: current?.revisionId });
        render({ path: result.path, pageId: result.pageId, revisionId: result.revisionId }, () => `Updated ${result.path ?? normalisePath(path)}`, globals);
      } catch (err) {
        if (!isRevisionConflict(err)) {
          throw err;
        }
        if (!options.force) {
          throw new CliError(
            `revision conflict: ${normalisePath(path)} changed on the server while you were editing. Your edits were NOT saved. Re-run with --force to overwrite, or re-edit to merge.`,
            { exitCode: EXIT.CONFLICT },
          );
        }
        info('Revision conflict — re-fetching latest revision and overwriting (--force)…', globals);
        const latest = await fetchCurrentPage(profile, path);
        if (latest === null || latest.pageId === undefined) {
          throw new CliError(`page ${normalisePath(path)} disappeared during --force retry`, { exitCode: EXIT.NOT_FOUND });
        }
        const result = await putPage(profile, { pageId: latest.pageId, body: edited, revisionId: latest.revisionId });
        render(
          { path: result.path, pageId: result.pageId, revisionId: result.revisionId },
          () => `Updated ${result.path ?? normalisePath(path)} (forced)`,
          globals,
        );
      }
    });
}

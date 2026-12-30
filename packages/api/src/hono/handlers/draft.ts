/**
 * RFC-0006 Phase 4 Batch 6 — `draft` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/draft.ts`. Three endpoints
 * (RFC-0004 Phase 3 — drafts):
 *
 *   POST   /pages/drafts        — create a draft at a path
 *   GET    /pages/drafts        — list the caller's own drafts
 *   DELETE /pages/drafts/:id    — cancel a draft
 *
 * Auth is shared with the `page` / `page-preview` / `pageCollab` /
 * `presence` resources: the `revision` handler already applies
 * `createJwtAuth(crowi)` broadly to `/pages/*` (see
 * `packages/api/src/hono/handlers/revision.ts`). This handler relies on
 * the established register order (`revision -> page -> page-preview ->
 * pageCollab -> presence -> draft -> ...` in `buildHonoApp`) and does
 * NOT install jwtAuth itself — Hono does not dedupe middleware by
 * reference; re-installing would cost a second JWT verify +
 * `User.findById` per request.
 *
 * Wire-format parity:
 *
 *  - 201 `{ pageId }` for both fresh creation and the caller's
 *    idempotent re-POST on their own draft path.
 *  - 400 `{ error: 'invalid_path' | 'path_taken', message }` for
 *    uncreatable paths / published-page collisions.
 *  - 400 `{ error: 'invalid_path', message: 'Page is not granted for the
 *    user' }` for a caller who may not create at the path, whatever occupies
 *    it or its trailing-slash twin.
 *  - 409 `{ error: 'path_taken_by_draft', owner, message }` when
 *    another user holds the draft.
 *  - 404 `{ error: 'draft_not_found', message }` collapses "no such
 *    draft", "not a draft", "not your draft", and malformed id into
 *    one response (existence leak guard).
 */
import { cancelDraftRoute, createDraftRoute, hasControlCharOrLoneSurrogate, listDraftsRoute, type PageContentType } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { type PageDocument, STATUS_DRAFT } from 'src/models/page';
import type { UserDocument } from 'src/models/user';
import { isAuthorizationFrozenError } from 'src/service/page-access/cutover-state';
import { readViewer } from 'src/service/page-authorization-read';
import { authorizeCreateScope } from 'src/service/page-authorization-write';
import { isArtifactBody } from 'src/service/page-body-write';
import { deletePageWithMode } from 'src/service/page-history/deletion';
import { isDeletedUserStatus, isDraftHiddenFrom, isValidObjectId, toISOStringOrNull } from 'src/util/ts-rest-helpers';

import type { CrowiRouteApp } from '../app';
import { applyScope } from '../middleware/require-scope';
import { creationConflictBody, creationPendingBody } from './page-creation-responses';

const debug = Debug('crowi:hono:handlers:draft');

/** MongoDB duplicate-key error code, raised by the unique `Page.path` index. */
const isDuplicateKeyError = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;

const ARTIFACT_DRAFT_REJECTED_MESSAGE = 'Artifact pages cannot be edited here. Use the CLI or MCP to edit the body.';

const DRAFT_NOT_FOUND_BODY = {
  error: 'draft_not_found' as const,
  message: 'Draft not found.',
};

export const registerDraftRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const Page = crowi.model('Page');
  const User = crowi.model('User');

  // RFC-0010 — drafts are page content (jwtAuth rides on the
  // revision-owned `/pages/*` apply). Create / cancel mutate, list reads.
  applyScope(app, createDraftRoute, 'pages:write');
  applyScope(app, listDraftsRoute, 'pages:read');
  applyScope(app, cancelDraftRoute, 'pages:write');

  return (
    app
      // --------------------------------------------------------------
      // POST /pages/drafts
      // --------------------------------------------------------------
      //
      // Create a draft at `path` with the default `GRANT_PUBLIC` grant.
      // The draft's author-only visibility is enforced entirely by
      // `status: 'draft'` (RFC-0005 Phase 1) — `findPage*` collapse
      // non-author access into 404, and listing / search / backlinks
      // all exclude other users' drafts by status. The grant stays
      // public so publish-on-save instantly makes the page visible
      // without a grant flip.
      .openapi(createDraftRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        // The seed revision's `body` is `required` and Mongoose rejects
        // an empty string. A brand-new draft is conceptually empty, so
        // seed a single newline — it renders to nothing and gives the
        // collab editor an effectively blank doc.
        const initialBody = body.initialBody && body.initialBody.length > 0 ? body.initialBody : '\n';
        const path = Page.normalizePath(body.path);

        debug('createDraft called', { path, userId: user._id.toString() });

        if (!Page.isCreatableName(path)) {
          return c.json({ error: 'invalid_path' as const, message: `Cannot create a page at this path (${path}).` }, 400);
        }

        // Decided before any lookup: the occupancy answers below would otherwise reveal Pages that a direct read
        // hides (stubs, Pages mid-move, drafts) to a caller who may not create here.
        if ((await authorizeCreateScope(crowi, path, user._id)) !== 'allow') {
          return c.json({ error: 'invalid_path' as const, message: 'Page is not granted for the user' }, 400);
        }

        // §6 (feature-update-pages-list-ux) — block the `/x` ↔ `/x/`
        // double-state at the editor's create entry point: if the
        // trailing-slash twin already exists as a real page, refuse the
        // draft. Surfaced via the existing `invalid_path` 400 (the message
        // is shown verbatim by the web `useCreateDraft` hook) rather than a
        // new draft error code, so the draft contract stays stable.
        // eslint-disable-next-line no-restricted-syntax -- trailing-slash twin occupancy check; only the twin's path reaches the response
        const twin = await Page.findExistingTwin(path);
        if (twin) {
          return c.json(
            { error: 'invalid_path' as const, message: `A page with the opposite trailing slash already exists at ${twin.path}. Portalize it instead.` },
            400,
          );
        }

        // Resolve a path already occupied by a page into the right
        // response — caller's own draft → 201 (idempotent), another
        // user's draft → 409 with owner info, anything published → 400.
        // `null` means the path is free.
        const resolveOccupied = async () => {
          // eslint-disable-next-line no-restricted-syntax -- path occupancy check before creating a draft; no body is returned
          const existing = (await Page.findOne({ path })) as PageDocument | null;
          if (!existing) return null;
          if (existing.status !== STATUS_DRAFT) {
            return c.json({ error: 'path_taken' as const, message: `A page already exists at ${path}.` }, 400);
          }
          // A creator-less draft is hidden from every caller, so it lands in the
          // "occupied by another user" answer below instead of throwing from
          // `isCreator`; it resolves to no owner and yields the opaque body.
          if (!isDraftHiddenFrom(existing, user)) {
            // An own draft that already holds an artifact body is never
            // reused as a Markdown draft: the caller (the Markdown editor)
            // would otherwise be handed an artifact page to edit.
            if (await isArtifactBody(crowi, existing)) {
              return c.json({ error: 'invalid_path' as const, message: ARTIFACT_DRAFT_REJECTED_MESSAGE }, 400);
            }
            return c.json({ pageId: existing._id.toString() }, 201);
          }
          const owner = existing.creator ? ((await User.findById(existing.creator)) as UserDocument | null) : null;
          if (!owner) {
            return c.json(
              {
                error: 'path_taken_by_draft' as const,
                owner: { id: '', username: 'unknown', displayName: 'unknown' },
                message: 'This page is being created by another user.',
              },
              409,
            );
          }
          if (isDeletedUserStatus(owner.status)) {
            return c.json(
              {
                error: 'path_taken_by_draft' as const,
                owner: { id: owner._id.toString(), username: '', displayName: '', deleted: true as const },
                message: 'This page is being created by a deleted user.',
              },
              409,
            );
          }
          return c.json(
            {
              error: 'path_taken_by_draft' as const,
              owner: { id: owner._id.toString(), username: owner.username, displayName: owner.name },
              message: `This page is being created by @${owner.username}.`,
            },
            409,
          );
        };

        const occupied = await resolveOccupied();
        if (occupied) return occupied;

        // Only for a page that would be new: a draft that already has such a path was returned above.
        if (hasControlCharOrLoneSurrogate(path)) {
          return c.json({ error: 'invalid_path' as const, message: `Cannot create a page at this path (${path}).` }, 400);
        }

        let created: Awaited<ReturnType<typeof Page.createDraftPage>>;
        try {
          created = await Page.createDraftPage(path, initialBody, user);
        } catch (err) {
          // A frozen cutover refuses the creation before anything was staged or inserted.
          if (isAuthorizationFrozenError(err)) {
            return c.json({ error: { code: 'AUTHORIZATION_FROZEN' as const, message: 'Authorization changes are frozen' as const } }, 409);
          }
          // A concurrent POST can win the unique-`path`-index race between the pre-check and the insert. Re-resolve
          // so the loser still gets the proper 400 / 409 instead of `invalid_path`.
          if (isDuplicateKeyError(err)) {
            const raced = await resolveOccupied();
            if (raced) return raced;
          }
          debug('createDraft failed: %s', (err as Error).name);
          return c.json({ error: 'invalid_path' as const, message: (err as Error).message || 'Failed to create draft.' }, 400);
        }

        if (created.kind === 'created') {
          debug('createDraft created draft page', { pageId: created.page._id.toString(), path });
          return c.json({ pageId: created.page._id.toString() }, 201);
        }

        // Under page-marker-producers the draft was accepted at its internal path and did not publish now. It is
        // never removed to compensate: its author resumes or cancels it by id.
        if (created.kind === 'not-published') {
          if (created.reason === 'pending') return c.json(creationPendingBody(created.pageId), 202);
          return c.json(creationConflictBody(created.reason, created.pageId), 409);
        }

        // The draft was inserted but its seed failed. Only a seed that definitely did not land leaves a Page with
        // no body behind, invisible in the editor but listed to its creator; that one is removed (RFC-0021 §5.1 —
        // through the hard delete, which also purges any orphaned Revision / history rows). A seed whose outcome could
        // not be judged may have landed, and its Page is never deleted to compensate. A cleanup failure must not
        // replace the 400, so it is only logged.
        if (created.seed === 'not-applied') {
          try {
            // eslint-disable-next-line no-restricted-syntax -- cleanup of the draft this request just created, scoped to its creator; not returned
            const orphan = (await Page.findOne({ _id: created.pageId, status: STATUS_DRAFT, creator: user._id })) as PageDocument | null;
            if (orphan) await deletePageWithMode(crowi, { pageId: orphan._id, path: orphan.path, actor: null, mode: 'internal_cleanup' });
          } catch (cleanupErr) {
            debug(
              'createDraft: failed to compensate-delete orphaned draft page %s: %s',
              created.pageId.toString(),
              (cleanupErr as Error)?.message ?? cleanupErr,
            );
          }
        }
        debug('createDraft seed failed:', { pageId: created.pageId.toString(), seed: created.seed });
        return c.json({ error: 'invalid_path' as const, message: 'Failed to create draft.' }, 400);
      })
      // --------------------------------------------------------------
      // GET /pages/drafts
      // --------------------------------------------------------------
      .openapi(listDraftsRoute, async (c) => {
        const user = c.get('user');
        debug('listDrafts called', { userId: user._id.toString() });

        // The caller's own drafts, under the same live read filter as every listing (a draft mid-transition is not listed).
        const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'live' });
        const drafts = (await Page.find({ status: STATUS_DRAFT, creator: user._id, $and: [viewer.readFilter] })
          .sort({ createdAt: -1 })
          .select('_id path createdAt updatedAt contentType')
          .lean()
          .exec()) as Array<{ _id: { toString(): string }; path: string; createdAt?: Date; updatedAt?: Date; contentType?: PageContentType }>;

        return c.json(
          {
            drafts: drafts.map((d) => ({
              pageId: d._id.toString(),
              path: d.path,
              contentType: d.contentType ?? ('markdown' as const),
              createdAt: toISOStringOrNull(d.createdAt) ?? new Date().toISOString(),
              updatedAt: toISOStringOrNull(d.updatedAt) ?? toISOStringOrNull(d.createdAt) ?? new Date().toISOString(),
            })),
          },
          200,
        );
      })
      // --------------------------------------------------------------
      // DELETE /pages/drafts/:id
      // --------------------------------------------------------------
      //
      // "No such draft", "not a draft", and "someone else's draft" all
      // collapse to the same 404 so draft existence is never leaked.
      .openapi(cancelDraftRoute, async (c) => {
        const user = c.get('user');
        const { id } = c.req.valid('param');
        debug('cancelDraft called', { id, userId: user._id.toString() });

        if (!isValidObjectId(id)) {
          return c.json(DRAFT_NOT_FOUND_BODY, 404);
        }

        // eslint-disable-next-line no-restricted-syntax -- cancel is scoped to a draft the caller created; only its id is returned
        const page = (await Page.findOne({ _id: id, status: STATUS_DRAFT, creator: user._id })) as PageDocument | null;
        if (!page) {
          return c.json(DRAFT_NOT_FOUND_BODY, 404);
        }

        // A physical delete of the Page and its revisions — the right semantics for "cancel": the path is freed and no
        // /trash redirect stub is left behind (unlike soft delete). This is the one user-facing removal, so a live
        // editor on this draft gets a reload prompt instead of silently saving into a deleted row.
        await deletePageWithMode(crowi, { pageId: page._id, path: page.path, actor: user._id, mode: 'creation_cancel' }, () =>
          Page.invalidateLiveCollabDoc(page._id, 'page-deleted'),
        );

        debug('cancelDraft removed draft', { id, path: page.path });
        return c.json({ pageId: id }, 200);
      })
  );
};

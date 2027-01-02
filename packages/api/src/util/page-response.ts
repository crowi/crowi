import { randomUUID } from 'node:crypto';
import type {
  Page,
  PageCallerAccess,
  PageContentType,
  PageListRow,
  PageListRowWithCallerAccess,
  PageWithCallerAccess,
  Revision,
  RevisionListRow,
  RevisionMetaShape,
} from '@crowi/api-contract';
import type { RenderActor, RenderContext } from '@crowi/plugin-api';
import type { Root } from 'mdast';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageDocument } from 'src/models/page';
import { createMongooseLikeRepository } from 'src/repository/mongoose/like-repository';
import { createMongooseSeenRepository } from 'src/repository/mongoose/seen-repository';
import { readPageRelationCounts } from 'src/service/page-list-relations';
import { metadataToRevisionMeta, type RevisionMetaContent } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { coreLogger } from 'src/renderer';
import { hasPendingRenderMarker, redispatchPendingCodeBlocks } from 'src/renderer/core';
import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import { type RevisionResponseSource, toRevisionBaseResponse, toRevisionBodyResponse } from './revision-response';
import type {
  PageListRowSource,
  PageMutationRevisionRow,
  PageMutationRow,
  PageViewAuthorRow,
  PageViewRevisionRow,
  PageViewRow,
} from 'src/repository/page-repository';
import { type PageResponseFields, toPageCommonResponseFields, toPageListRowResponse } from './page-list-response';
import {
  hasProjectedRevision,
  type ProjectedPageResponse,
  type ProjectedPageResponseWithCallerAccess,
  pickStoredMeta,
  type RevisionResponseOptions,
  resolveRevisionMeta,
  toPageViewRevisionResponse,
} from './page-view-response';
import { type PopulatedUser, resolvePageUserSource, toPlainPageUserSource, toStringId } from './ts-rest-helpers';

/**
 * Shape of a populated `revision` field as it appears on Mongoose documents
 * after `.populate('revision', ...)`. `path` mirrors `Page.path` and `body`
 * is the markdown source. `author` may itself be populated (full user) or
 * remain an `ObjectId` ref — we narrow with `isPopulatedUser` at the call
 * site.
 */
export interface PopulatedRevision {
  _id: Types.ObjectId;
  path: string;
  body: string;
  format?: string;
  author?: PopulatedUser | null;
  createdAt?: Date;
  dateKnown?: boolean;
  meta?: RevisionMetaContent;
  /** RFC-0002 Phase 3 — transformed mdast persisted verbatim. */
  renderedAst?: unknown;
  /** RFC-0002 round 3.1 — semver of the pipeline that produced `renderedAst`. */
  rendererVersion?: string;
  /** RFC-0010 — edit channel ('web' | 'oauth' | 'pat'); absent = web. */
  editVia?: 'web' | 'oauth' | 'pat';
  /**
   * RFC-0020 §1 — this Revision's own content discriminator, authoritative
   * for render behavior. Missing (legacy row) normalizes to `'markdown'`
   * in `toRevisionResponse`.
   */
  contentType?: PageContentType;
}

/**
 * Revision as populated for list rows (`PAGE_LIST_REVISION_SELECT`): the
 * body, AST and meta are not read from the database at all.
 */
export type PopulatedRevisionListRow = Omit<PopulatedRevision, 'body' | 'meta' | 'renderedAst'>;

/**
 * Looser shape than `PageDocument`: covers both Mongoose documents and the
 * plain objects produced by `.toObject()` / `.lean()`. Every field is
 * optional except `_id` + `path` so populated and unpopulated views (e.g.
 * search hit pre-populate) both fit. The access fields ride along for the
 * search indexer; the HTTP serializer does not emit them.
 */
export interface PageLike extends Pick<PageDocument, 'effectiveAccessPolicyId' | 'accessGeneration' | 'accessPolicyTransition'> {
  _id: Types.ObjectId | string;
  path: string;
  revision?: PopulatedRevision | PopulatedRevisionListRow | Types.ObjectId | null;
  redirectTo?: string | null;
  status?: string | null;
  grant?: number;
  grantedUsers?: (Types.ObjectId | string)[];
  creator?: PopulatedUser | Types.ObjectId | null;
  lastUpdateUser?: PopulatedUser | Types.ObjectId | null;
  commentCount?: number;
  extended?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
  latestRevision?: Types.ObjectId | string;
  /**
   * RFC-0020 §1 — denormalized list-view hint copied from the current
   * Revision's `contentType`. Missing normalizes to `'markdown'` in
   * `pageToResponse`; not an authority for a populated `revision`'s own
   * render behavior (see `PopulatedRevision.contentType`).
   */
  contentType?: PageContentType;
  toObject?: () => PageLike;
}

/**
 * D-2 — the 3 fields `populatePageRelationData` resolves per request
 * viewer, required (not optional) so `pageToResponse` can read them
 * without a `?? 0` / `?? false` default. That absence of a default is the
 * enforcement: a `PageDocument | PageLike` that never went through the
 * helper cannot satisfy this intersection, so passing it to
 * `pageToResponse` fails type-check instead of silently emitting 0/false.
 */
export interface PageRelationCounts {
  likerCount: number;
  seenUsersCount: number;
  isLiked: boolean;
}

export type EnrichedPage = (PageDocument | PageLike) & PageRelationCounts;

/**
 * Response-boundary helper (spec D-2) — resolves `likerCount` /
 * `seenUsersCount` / viewer `isLiked` for every Page object in `pages` from
 * a FIXED bulk-query budget (3 with an authenticated viewer, 2 without),
 * independent of how many Page objects are passed — including duplicate
 * objects that reference the same page id (e.g. the same page appearing in
 * both `recentPages` and `recentBookmarks[].page` on a profile response).
 *
 * De-duplication happens ONLY to shrink the bulk-query `$in` input; the
 * returned array mirrors `pages` in length, order, and identity — every
 * element (including duplicates) is mutated in place and returned, never
 * just a "first occurrence". Callers must rebind their local variable from
 * the return value (`pages = await populatePageRelationData(...)`); the
 * static type of the original binding does not change from this mutation
 * alone (`as EnrichedPage` on the old binding is banned — it would strip
 * the type-check enforcement described on `PageRelationCounts` above).
 *
 * Every bulk query here is pinned to primary (`readPreference: 'primary'`)
 * — a like/unlike response reflects THIS request's own just-completed
 * write, and a stale secondary read would show it reverted (spec D-2).
 */
export async function populatePageRelationData(crowi: Crowi, pages: Array<PageDocument | PageLike>, requestUser: UserDocument | null): Promise<EnrichedPage[]> {
  if (pages.length === 0) return [];

  const relationsOf = await readPageRelationCounts(
    { likes: createMongooseLikeRepository(crowi.model('Like')), seen: createMongooseSeenRepository(crowi.model('Seen')) },
    pages.map((page) => toStringId(page._id)),
    requestUser ? toStringId(requestUser._id) : null,
  );

  for (const page of pages) {
    // Absent from the bulk-query result map means "0 rows for this page", not "not queried".
    Object.assign(page as PageLike & Partial<PageRelationCounts>, relationsOf(toStringId(page._id)));
  }

  return pages as EnrichedPage[];
}

/**
 * Heuristic: a `revision` field is populated when it has the `_id` + `path`
 * + `body` triplet. Plain `ObjectId` refs only carry `_id`.
 */
export const isPopulatedRevision = (value: unknown): value is PopulatedRevision => {
  return typeof value === 'object' && value !== null && '_id' in value && 'path' in value && 'body' in value;
};

/**
 * List-row counterpart of `isPopulatedRevision`: a populated revision is an
 * object carrying `_id` + string `path`; the body is not required because
 * list rows are fetched without it. A bare `ObjectId` has no `path`.
 */
export const isPopulatedRevisionListRow = (value: unknown): value is PopulatedRevisionListRow => {
  return typeof value === 'object' && value !== null && '_id' in value && typeof (value as { path?: unknown }).path === 'string';
};

/** Delegates to the one Revision projection (`toPageViewRevisionResponse`); see it for the artifact Revision rule. */
export const toRevisionResponse = (revision: PopulatedRevision, options: RevisionResponseOptions = {}): Revision =>
  toPageViewRevisionResponse(
    {
      ...toRevisionResponseSource(revision),
      body: revision.body,
      meta: revision.meta,
      renderedAst: revision.renderedAst,
      rendererVersion: revision.rendererVersion,
    },
    options,
  );

const toRevisionResponseSource = (revision: PopulatedRevisionListRow): RevisionResponseSource => ({
  id: revision._id.toString(),
  path: revision.path,
  format: revision.format,
  author: revision.author ? toPlainPageUserSource(revision.author) : null,
  editVia: revision.editVia,
  createdAt: revision.createdAt,
  ...(revision.dateKnown === false ? { dateKnown: false as const } : {}),
  contentType: revision.contentType,
});

export const revisionToListRowResponse = (revision: PopulatedRevisionListRow): RevisionListRow => {
  return toRevisionBaseResponse(toRevisionResponseSource(revision)) as RevisionListRow;
};

/**
 * Async fallback compute for revision render artifacts (meta +
 * renderedAst). Detail endpoints (getPage, getRevision) call this AFTER
 * `pageToResponse` so the projection path stays sync; meta + AST get
 * attached to the populated revision response in one go.
 *
 * Why one call instead of two: legacy revisions (Phase 1: only `toc`
 * stored / Phase 2: meta but no `renderedAst`) would otherwise trigger
 * back-to-back `runMetadata` + `runRender` invocations, each running a
 * full parse+transform+shiki pipeline on the same body. `runRender`
 * already produces both, so fold the calls into one and pull the
 * needed pieces out.
 *
 * Stored values stay authoritative on merge: Phase 1's `toc` (the
 * anchor ids the heading stamper aligns against) wins over recomputed
 * ones, and a stored `renderedAst` is returned verbatim without
 * re-rendering — but only when its `rendererVersion` matches the
 * running pipeline (`astIsFresh` below). A stale-version AST is instead
 * recomputed on every call (no write-back to the stored document).
 */
export const computeRevisionRenderArtifactsAsync = async (
  crowi: Crowi,
  storedMeta: RevisionMetaContent | undefined,
  storedAst: unknown,
  body: string,
  actor: RenderActor,
  storedRendererVersion?: string,
  pageId?: string,
): Promise<{ meta?: RevisionMetaShape; renderedAst?: unknown; renderedAstArtifactKey?: string }> => {
  const fromStored = storedMeta ? pickStoredMeta(storedMeta) : {};
  // Phase 2-written revisions persist every meta sub-field (even empty
  // arrays); the presence of these 3 is the marker that no fallback is
  // needed for meta. The additive `rawSpaceLinks` / `relativeLinks` are
  // deliberately NOT part of this gate: including them would mark every
  // revision written before those fields existed as incomplete.
  const metaIsComplete = fromStored.wikiLinks !== undefined && fromStored.mentions !== undefined && fromStored.codeBlockLanguages !== undefined;
  const astIsStored = storedAst !== undefined;
  // RFC-0002 round 3.1 / RFC-0023 §13: a stored `rendererVersion` that
  // does NOT exactly match the running pipeline marks the AST as stale.
  // The old missing-version special case ("undefined === trust the
  // stored AST") is REMOVED: `rebuild rendered-ast` now exists to
  // backfill every pre-existing revision, and the rollout procedure
  // requires running it right after deploying a version bump — the
  // per-read recompute below is the documented interim cost until that
  // backfill completes.
  const astIsFresh = astIsStored && storedRendererVersion === RENDERER_PIPELINE_VERSION;

  // feature-plugin-renderer-mermaid spec §5 — every return site below
  // that would otherwise serve `storedAst` verbatim (both branches that
  // guard on `astIsFresh`) instead serves this: a cheap no-op for the
  // overwhelming majority of pages (no `renderPending` marker
  // anywhere), or a narrowly-scoped retry of just the marked nodes.
  // Computed once, up front, and reused by every `astIsFresh` branch —
  // never computed when `!astIsFresh` (that path recomputes the AST
  // fully via `runRender` below instead).
  const pendingResolved = astIsFresh ? await resolvePendingRenderNodes(crowi, storedAst, actor, pageId) : { ast: storedAst, changed: false };
  const freshStoredAst = pendingResolved.ast;
  // RFC-0023 §14 — identity of the AST artifact THIS response serves.
  // Verbatim stored AST → the stable `rendererVersion`; a tree the
  // pending retry actually changed, or an on-the-fly recompute → a
  // per-response nonce, so the web render memo re-runs exactly when the
  // served tree can differ under the same `revisionId`.
  const artifactKey = astIsFresh && !pendingResolved.changed ? RENDERER_PIPELINE_VERSION : randomUUID();

  if (metaIsComplete && astIsFresh) {
    return {
      meta: Object.keys(fromStored).length > 0 ? fromStored : undefined,
      renderedAst: freshStoredAst,
      renderedAstArtifactKey: artifactKey,
    };
  }
  if (!body) {
    return {
      meta: metaIsComplete && Object.keys(fromStored).length > 0 ? fromStored : undefined,
      renderedAst: astIsFresh ? freshStoredAst : undefined,
      ...(astIsFresh ? { renderedAstArtifactKey: artifactKey } : {}),
    };
  }

  // `pageId` threads through so the Phase 4+ plugin-dispatch transforms
  // (embed-tag / url-inline-expand / code-block) can fire on the
  // fallback path the same way they do at save time. Callers that
  // genuinely don't know the page (unit tests, orphan revision bodies)
  // can omit it — dispatch then degrades to no-op and the `code` /
  // `@[tag](url)` nodes survive as plain text.
  const { metadata, renderedAst } = await crowi.getRenderer().runRender(body, { mode: 'read', pageId, actor });
  const fresh = pickStoredMeta(metadataToRevisionMeta(metadata));
  // Tie the toc source to the AST source. When the stored AST is fresh
  // (`astIsFresh`), we serve `storedAst` and keep the stored-wins merge
  // byte-identical to today, so the toc's anchorIds stay aligned with the
  // stored heading ids. When the AST is stale (version mismatch / absent), we
  // serve the freshly RECOMPUTED `renderedAst`, whose heading ids are slugged
  // from the STRIPPED heading text — so the served toc must ALSO be the
  // recomputed one, or a pre-0.7.0 HTML-heading revision would ship a stale
  // raw-derived `anchorId` that no longer matches any rendered heading `id`
  // (broken TOC click / scroll-spy on exactly the `<font>` legacy content this
  // feature targets). Other meta fields stay stored-wins either way.
  const mergedMeta: RevisionMetaShape = astIsFresh ? { ...fresh, ...fromStored } : { ...fresh, ...fromStored, toc: fresh.toc };
  return {
    meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
    renderedAst: astIsFresh ? freshStoredAst : renderedAst,
    // Stale path recomputed the whole tree on the fly (nothing is
    // written back) — `artifactKey` is already a per-response nonce there.
    renderedAstArtifactKey: artifactKey,
  };
};

/**
 * feature-plugin-renderer-mermaid spec §5 — scan a stored `renderedAst`
 * for `data.renderPending` markers (left by a save-time admission-
 * control / child-process infra failure, `code-block-dispatch.ts`'s
 * `makeCodeBlockDispatch`) and, if any are found, retry ONLY those nodes
 * via `redispatchPendingCodeBlocks` (`priority: 'high'`).
 *
 * No-op (returns `storedAst` unchanged, no clone) for the overwhelming
 * majority of reads — pages with no pending marker anywhere, or a
 * `storedAst` shape too far from a mdast `Root` to scan (defensive; the
 * marker never being present there is the expected case for those too).
 * The tree is deep-cloned before any mutation so this NEVER writes back
 * into the Mongoose-owned `Revision.renderedAst` object the caller
 * passed in — only the returned value (this request's response) reflects
 * a successful retry; the next read repeats this same scan against the
 * still-unmodified stored document.
 */
export async function resolvePendingRenderNodes(
  crowi: Crowi,
  storedAst: unknown,
  actor: RenderActor,
  pageId: string | undefined,
): Promise<{ ast: unknown; changed: boolean }> {
  if (!pageId) return { ast: storedAst, changed: false }; // no page identity to key a cache entry on — degrade to no-op, same as the rest of this file
  if (!isMdastRootLike(storedAst)) return { ast: storedAst, changed: false };
  if (!hasPendingRenderMarker(storedAst)) return { ast: storedAst, changed: false };

  const renderer = crowi.getRenderer();
  const workingTree = structuredClone(storedAst);
  const ctx: RenderContext = { mode: 'read', log: coreLogger, actor };
  const { changed } = await redispatchPendingCodeBlocks(workingTree, renderer.registry, ctx, { cache: renderer.cache, pageId });
  return changed ? { ast: workingTree, changed: true } : { ast: storedAst, changed: false };
}

function isMdastRootLike(value: unknown): value is Root {
  return (
    typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'root' && Array.isArray((value as { children?: unknown }).children)
  );
}

export type PageToResponseOptions = RevisionResponseOptions & {
  /** The caller's access to this Page. Absent: the field is omitted. An explicit `null` (unknown) is kept. */
  access?: PageCallerAccess | null;
};

/**
 * A Page's own fields as plain values (everything except `revision` and the relation counts).
 * latestRevision is a dynamic, non-schema property assigned by populatePageData (like
 * likerCount / seenUsersCount / isLiked), so it must be read off `dynamic` — `toObject()` strips it.
 * Reading it off `pageObj` (the toObject result) always yielded `undefined`, which made the web
 * stale-revision banner (`latestRevision !== revision._id`) never fire when viewing a page at
 * `?revision_id=` a past version.
 */
export const toPageBaseSource = (pageObj: PageLike, dynamic: PageLike): Omit<PageListRowSource, 'revision'> => ({
  id: toStringId(pageObj._id),
  path: pageObj.path,
  redirectTo: pageObj.redirectTo,
  status: pageObj.status,
  grant: pageObj.grant,
  creator: resolvePageUserSource(pageObj.creator),
  lastUpdateUser: resolvePageUserSource(pageObj.lastUpdateUser),
  commentCount: pageObj.commentCount,
  extended: pageObj.extended,
  createdAt: pageObj.createdAt,
  updatedAt: pageObj.updatedAt,
  latestRevision: dynamic.latestRevision ? toStringId(dynamic.latestRevision) : undefined,
  contentType: pageObj.contentType,
});

const toPlainPageLike = (page: PageDocument | PageLike): PageLike =>
  typeof (page as PageDocument).toObject === 'function' ? (page as PageDocument).toObject() : (page as PageLike);

/** A Page document (or plain row) with its list-row revision, as plain values the list mapper turns into a response. */
export const toPageListRowSource = (page: PageDocument | PageLike): PageListRowSource => {
  const pageObj = toPlainPageLike(page);
  const canonicalRevisionId = toRevisionPointer(pageObj.revision);
  const base = { ...toPageBaseSource(pageObj, page as PageLike), canonicalRevisionId };
  return pageObj.revision && isPopulatedRevisionListRow(pageObj.revision) ? { ...base, revision: toRevisionResponseSource(pageObj.revision) } : base;
};

/** A `revision` reference as it is stored, whether or not it was populated. */
const toRevisionPointer = (reference: unknown): string | null => {
  if (!reference) return null;
  // A populated Revision may lack `path`, so only `_id` tells it apart from a pointer.
  return String((reference as { _id?: unknown })._id ?? reference);
};

const asDateOrNull = (value: unknown): Date | null => (value instanceof Date ? value : null);

const toPageViewAuthor = (user: NonNullable<PageListRowSource['creator']>): PageViewAuthorRow => ({ ...user, createdAt: asDateOrNull(user.createdAt) });

/**
 * What a view and a like/unlike answer share: the base row with its dates and authors as Dates, and the populated
 * Revision with its body (null when the Page has none). Nothing here reads the Revision's meta, AST or renderer
 * version; the view adds those on top.
 */
const toPageDetailRowParts = (
  page: PageDocument,
): { base: Omit<PageMutationRow, 'revision'>; plainRevision: PopulatedRevision | null; revision: PageMutationRevisionRow | null } => {
  const pageObj = toPlainPageLike(page);
  const base = toPageBaseSource(pageObj, page as PageLike);
  const plainRevision = pageObj.revision && isPopulatedRevision(pageObj.revision) ? pageObj.revision : null;
  const source = plainRevision ? toRevisionResponseSource(plainRevision) : null;
  return {
    base: {
      ...base,
      createdAt: asDateOrNull(base.createdAt),
      updatedAt: asDateOrNull(base.updatedAt),
      creator: base.creator ? toPageViewAuthor(base.creator) : null,
      lastUpdateUser: base.lastUpdateUser ? toPageViewAuthor(base.lastUpdateUser) : null,
    },
    plainRevision,
    revision:
      plainRevision && source
        ? { ...source, author: source.author ? toPageViewAuthor(source.author) : null, createdAt: asDateOrNull(source.createdAt), body: plainRevision.body }
        : null,
  };
};

/**
 * A viewed Page document as plain values: the common source of the list rows plus the selected Revision with its body.
 * The Revision's `meta` comes from the plain (`toObject()`) revision, never the Document's, so no Mongoose
 * subdocument array reaches a row; `renderedAst` is the stored Mixed value itself, untouched.
 */
export const toPageViewRowSource = (page: PageDocument): PageViewRow => {
  const { base, plainRevision, revision: commonRevision } = toPageDetailRowParts(page);
  const liveRevision = page.revision as unknown;
  const storedRevision = plainRevision && isPopulatedRevision(liveRevision) ? liveRevision : null;
  const plainMeta = plainRevision?.meta ? pickStoredMeta(plainRevision.meta) : undefined;
  const revision: PageViewRevisionRow | null =
    plainRevision && commonRevision
      ? {
          ...commonRevision,
          meta: plainMeta,
          renderedAst: storedRevision ? storedRevision.renderedAst : plainRevision.renderedAst,
          rendererVersion: plainRevision.rendererVersion,
        }
      : null;
  return {
    ...base,
    revision,
    renderSource:
      revision && storedRevision
        ? {
            body: storedRevision.body,
            meta: plainMeta,
            renderedAst: storedRevision.renderedAst,
            rendererVersion: storedRevision.rendererVersion,
            contentType: storedRevision.contentType,
          }
        : null,
  };
};

/**
 * The Page a like or unlike answers with as plain values: what the default `pageToResponse` reads, with dates as Dates
 * (or null) and no Revision meta or AST, which that response never carries.
 */
export const toPageMutationRowSource = (page: PageDocument): PageMutationRow => {
  const { base, revision } = toPageDetailRowParts(page);
  return revision ? { ...base, revision } : base;
};

// Page fields shared by the detail and list-row serializers (everything
// except `revision`, which differs per shape).
const pageCommonFields = (page: EnrichedPage): { pageObj: PageLike; fields: PageResponseFields } => {
  const pageObj = toPlainPageLike(page);
  return {
    pageObj,
    fields: toPageCommonResponseFields({
      ...toPageBaseSource(pageObj, page as PageLike),
      likerCount: page.likerCount,
      seenUsersCount: page.seenUsersCount,
      isLiked: page.isLiked,
    }),
  };
};

/**
 * Project a populated Page document (or plain `PageLike`) into the contract
 * Page shape. Unpopulated refs collapse safely:
 *   - revision: ObjectId-ref → undefined
 *   - creator / lastUpdateUser: ObjectId-ref → null
 *
 * `page` must already be `EnrichedPage` (spec D-2) — the caller has run it
 * through `populatePageRelationData` first. `likerCount` / `seenUsersCount`
 * / `isLiked` are read directly off `page` with no `?? 0` / `?? false`
 * fallback; a Page that never went through the helper fails type-check
 * here rather than silently emitting zeroed-out counts.
 *
 * Overloads: an `access` that is a value or `null` yields the caller-access
 * variant. Narrow `revision` with `hasProjectedRevision`.
 */
export function pageToResponse(
  page: EnrichedPage,
  options: PageToResponseOptions & { access: PageWithCallerAccess['access'] },
): ProjectedPageResponseWithCallerAccess;
export function pageToResponse(page: EnrichedPage, options?: PageToResponseOptions): ProjectedPageResponse;
export function pageToResponse(page: EnrichedPage, options: PageToResponseOptions = {}): ProjectedPageResponse {
  const { pageObj, fields } = pageCommonFields(page);

  return {
    _id: toStringId(pageObj._id),
    path: pageObj.path,
    revision:
      pageObj.revision && isPopulatedRevision(pageObj.revision)
        ? toRevisionResponse(pageObj.revision, { withMeta: options.withMeta, withRenderedAst: options.withRenderedAst })
        : undefined,
    ...fields,
    ...(options.access !== undefined ? { access: options.access } : {}),
  };
}

/**
 * Page-list-row counterpart of `pageToResponse`: the revision is serialized
 * without body / meta / AST and never reads them, so rows fetched with
 * `PAGE_LIST_REVISION_SELECT` stay populated on the wire.
 */
export function pageToListRowResponse(page: EnrichedPage): PageListRow;
export function pageToListRowResponse(page: EnrichedPage, access: PageCallerAccess | null): PageListRowWithCallerAccess;
export function pageToListRowResponse(page: EnrichedPage, access?: PageCallerAccess | null): PageListRow {
  const row = toPageListRowResponse({ ...toPageListRowSource(page), likerCount: page.likerCount, seenUsersCount: page.seenUsersCount, isLiked: page.isLiked });
  return access !== undefined ? { ...row, access } : row;
}

export { hasProjectedRevision, resolveRevisionMeta };
export type { ProjectedPageResponse, ProjectedPageResponseWithCallerAccess, RevisionResponseOptions };

import { randomUUID } from 'node:crypto';
import type {
  Page,
  PageCallerAccess,
  PageContentType,
  PageListRow,
  PageListRowWithCallerAccess,
  PageWithCallerAccess,
  PageWithRevision,
  Revision,
  RevisionListRow,
  RevisionMetaShape,
} from '@crowi/api-contract';
import type { RenderActor, RenderContext } from '@crowi/plugin-api';
import type { Root } from 'mdast';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageDocument } from 'src/models/page';
import { metadataToRevisionMeta, type RevisionMetaContent } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { coreLogger } from 'src/renderer';
import { hasPendingRenderMarker, redispatchPendingCodeBlocks } from 'src/renderer/core';
import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import { type RevisionResponseSource, toRevisionBaseResponse, toRevisionBodyResponse } from './revision-response';
import { type PopulatedUser, resolvePageUser, toISOStringOrNull, toPlainPageUserSource, toStringId } from './ts-rest-helpers';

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

  const Like = crowi.model('Like');
  const Seen = crowi.model('Seen');

  const idSet = new Set<string>();
  for (const page of pages) idSet.add(toStringId(page._id));
  const ids = Array.from(idSet);

  const [likeCounts, seenCounts, likedPageIds] = await Promise.all([
    Like.getCountsByPageIds(ids, { readPreference: 'primary' }),
    Seen.getCountsByPageIds(ids, { readPreference: 'primary' }),
    requestUser != null ? Like.getLikedPageIdsByUser(ids, requestUser._id, { readPreference: 'primary' }) : Promise.resolve(new Set<string>()),
  ]);

  for (const page of pages) {
    const id = toStringId(page._id);
    const target = page as PageLike & Partial<PageRelationCounts>;
    // Absent from the bulk-query result map means "0 rows for this page",
    // not "not queried" — every id in `pages` is in `ids` above.
    target.likerCount = likeCounts.get(id) ?? 0;
    target.seenUsersCount = seenCounts.get(id) ?? 0;
    target.isLiked = likedPageIds.has(id);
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

// Epoch fallback (not "now") so a document missing timestamps doesn't
// look like it was just created — schema only requires the field be set.
const EPOCH_ISO = new Date(0).toISOString();

export interface RevisionResponseOptions {
  /**
   * Emit `revision.meta` (currently just `meta.toc`). Off by default —
   * only single-revision read paths (getPage, getRevision) consume it.
   * List endpoints (listPages, search hits, recently-viewed, bookmarks,
   * me) skip it: the TOC adds payload weight without being rendered.
   */
  withMeta?: boolean;
  /**
   * RFC-0002 Phase 3: emit `revision.renderedAst` (transformed mdast
   * the web client renders directly). Off by default — list endpoints
   * skip it because the AST is 5-10x the body size in JSON form.
   * Only single-page detail (getPage) and single-revision detail
   * (getRevision) opt in. Legacy revisions without a stored
   * `renderedAst` are filled in by `computeRevisionRenderedAstAsync`.
   */
  withRenderedAst?: boolean;
}

export const toRevisionResponse = (revision: PopulatedRevision, options: RevisionResponseOptions = {}): Revision => {
  const contentType = revision.contentType ?? 'markdown';
  // RFC-0020 §1 — an artifact Revision's response carries only its body +
  // kind, never the Markdown-derived fields, regardless of what happens to
  // be stored. `prepareRevision` never writes `meta` / `renderedAst` /
  // `rendererVersion` onto an artifact Revision, but the response contract
  // doesn't lean on that as its only guard — gating here means a response
  // never leaks those fields even from a row that reached this shape some
  // other way (legacy data, a future writer bug).
  const isMarkdown = contentType === 'markdown';
  return {
    ...(toRevisionBodyResponse({ ...toRevisionResponseSource(revision), body: revision.body }) as Revision),
    // Sync path: only emits stored meta + renderedAst. Detail endpoints
    // (getPage, getRevision) compose with `computeRevisionRenderArtifactsAsync`
    // afterwards to fold in the on-the-fly fallback for legacy revisions.
    meta: isMarkdown ? resolveRevisionMeta(revision.meta, options.withMeta) : undefined,
    // The stored value is a bare mdast Root (never an envelope) — the
    // legacy member of the contract union. Cast at this boundary; the
    // detail endpoints overwrite it via `pickRenderedAstShape` anyway.
    ...(isMarkdown && options.withRenderedAst
      ? { renderedAst: revision.renderedAst as Revision['renderedAst'], rendererVersion: revision.rendererVersion }
      : {}),
  };
};

const toRevisionResponseSource = (revision: PopulatedRevisionListRow): RevisionResponseSource => ({
  id: revision._id.toString(),
  path: revision.path,
  format: revision.format,
  author: revision.author ? toPlainPageUserSource(revision.author) : null,
  editVia: revision.editVia,
  createdAt: revision.createdAt,
  contentType: revision.contentType,
});

export const revisionToListRowResponse = (revision: PopulatedRevisionListRow): RevisionListRow => {
  return toRevisionBaseResponse(toRevisionResponseSource(revision)) as RevisionListRow;
};

export const resolveRevisionMeta = (stored: RevisionMetaContent | undefined, emit: boolean | undefined): RevisionMetaShape | undefined => {
  if (!emit) return undefined;
  if (!stored) return undefined;
  const out = pickStoredMeta(stored);
  return Object.keys(out).length > 0 ? out : undefined;
};

// Avoids leaking Mongoose internals (the document carries `$__` etc.)
// into the response shape.
function pickStoredMeta(stored: RevisionMetaContent): RevisionMetaShape {
  const out: RevisionMetaShape = {};
  if (stored.toc !== undefined) out.toc = stored.toc;
  if (stored.wikiLinks !== undefined) out.wikiLinks = stored.wikiLinks;
  if (stored.mentions !== undefined) out.mentions = stored.mentions;
  if (stored.codeBlockLanguages !== undefined) out.codeBlockLanguages = stored.codeBlockLanguages;
  // feature-backlink-raw-space-metadata: additive field, picked the same
  // way as the other 3 — but deliberately NOT part of `metaIsComplete`
  // below (see that constant's comment).
  if (stored.rawSpaceLinks !== undefined) out.rawSpaceLinks = stored.rawSpaceLinks;
  if (stored.relativeLinks !== undefined) out.relativeLinks = stored.relativeLinks;
  return out;
}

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
async function resolvePendingRenderNodes(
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

// The public keys the detail and list-row serializers share: everything except
// `_id`, `path`, `revision` and `access`. Derived from the contract so a field
// that drifts from the published schema fails type-check.
type PageResponseFields = Pick<
  PageWithRevision,
  | 'redirectTo'
  | 'status'
  | 'grant'
  | 'creator'
  | 'lastUpdateUser'
  | 'commentCount'
  | 'extended'
  | 'createdAt'
  | 'updatedAt'
  | 'latestRevision'
  | 'likerCount'
  | 'seenUsersCount'
  | 'isLiked'
  | 'contentType'
>;

/** `pageToResponse` result: `revision` is absent when the page carries no populated Revision. */
export type ProjectedPageResponse = Pick<Page, '_id' | 'path' | 'access'> & PageResponseFields & { revision?: Revision };
export type ProjectedPageResponseWithCallerAccess = ProjectedPageResponse & Pick<PageWithCallerAccess, 'access'>;

/** Narrows a projected page to one that carries its Revision, keeping any `access` guarantee. */
export const hasProjectedRevision = <T extends ProjectedPageResponse>(page: T): page is T & { revision: Revision } => page.revision !== undefined;

// Page fields shared by the detail and list-row serializers (everything
// except `revision`, which differs per shape).
const pageCommonFields = (page: EnrichedPage): { pageObj: PageLike; fields: PageResponseFields } => {
  const pageObj: PageLike = typeof (page as PageDocument).toObject === 'function' ? (page as PageDocument).toObject() : (page as PageLike);
  // latestRevision / likerCount / seenUsersCount / isLiked are dynamic
  // properties assigned onto the Mongoose document (populatePageData,
  // populatePageRelationData) rather than schema fields — toObject() drops
  // them, so they must be read off the original `page`, not `pageObj`.
  const dynamic = page as PageLike;

  return {
    pageObj,
    fields: {
      redirectTo: pageObj.redirectTo || null,
      status: (pageObj.status as 'wip' | 'published' | 'deleted' | 'deprecated' | 'draft') || undefined,
      grant: pageObj.grant,
      creator: resolvePageUser(pageObj.creator),
      lastUpdateUser: resolvePageUser(pageObj.lastUpdateUser),
      commentCount: pageObj.commentCount || 0,
      extended: pageObj.extended,
      createdAt: toISOStringOrNull(pageObj.createdAt) || EPOCH_ISO,
      updatedAt: toISOStringOrNull(pageObj.updatedAt) || undefined,
      // latestRevision is a dynamic, non-schema property assigned by
      // populatePageData (like likerCount / seenUsersCount below), so it must be
      // read off `dynamic` — `toObject()` strips it. Reading it off `pageObj`
      // (the toObject result) always yielded `undefined`, which made the web
      // stale-revision banner (`latestRevision !== revision._id`) never fire when
      // viewing a page at `?revision_id=` a past version.
      latestRevision: dynamic.latestRevision ? toStringId(dynamic.latestRevision) : undefined,
      likerCount: page.likerCount,
      seenUsersCount: page.seenUsersCount,
      isLiked: page.isLiked,
      contentType: pageObj.contentType ?? 'markdown',
    },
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
  const { pageObj, fields } = pageCommonFields(page);

  return {
    _id: toStringId(pageObj._id),
    path: pageObj.path,
    revision: pageObj.revision && isPopulatedRevisionListRow(pageObj.revision) ? revisionToListRowResponse(pageObj.revision) : undefined,
    ...fields,
    ...(access !== undefined ? { access } : {}),
  };
}

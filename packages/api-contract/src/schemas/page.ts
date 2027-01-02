import { z } from '@hono/zod-openapi';
import { PAGE_OPERATION_REQUIREMENTS } from '../util/page-operation-requirements';
import { RevisionTypeSchema } from './collab';
import { ApiErrorSchema } from './common';
import { PageCallerAccessSchema } from './page-caller-access';
import { RenderedAstArtifactKeySchema, RenderedAstValueSchema } from './rendered-ast';
import { DeletedUserMarkerSchema, UserEmailSchema, UserPublicSchema } from './user-public';

// Page grant enum - matches Page model constants
export const PageGrantSchema = z.enum(['1', '2', '3', '4']).transform((val) => Number(val));
export const PageGrantEnum = {
  PUBLIC: 1,
  RESTRICTED: 2,
  SPECIFIED: 3,
  OWNER: 4,
} as const;

// Page status enum - matches Page model constants. `'draft'` (RFC-0004)
// surfaces on the listing when the viewer reads their own unpublished
// drafts, so the schema must accept it or the row's `status` would be
// elided client-side and the UI couldn't render a "draft" indicator.
export const PageStatusSchema = z.enum(['wip', 'published', 'deleted', 'deprecated', 'draft']);
export const PageStatusEnum = {
  WIP: 'wip',
  PUBLISHED: 'published',
  DELETED: 'deleted',
  DEPRECATED: 'deprecated',
  DRAFT: 'draft',
} as const;

// Page type enum
export const PageTypeSchema = z.enum(['portal', 'user', 'public']);
export const PageTypeEnum = {
  PORTAL: 'portal',
  USER: 'user',
  PUBLIC: 'public',
} as const;

// RFC-0020 — body content discriminator. Distinct from `RevisionTypeSchema`
// (`snapshot | incremental`, the storage representation): this is what the
// bytes ARE (Markdown source vs. sandboxed HTML artifact), not how they were
// persisted. `Revision.contentType` is the authority; `Page.contentType` is
// a denormalized list-view hint copied from the Page's current Revision.
export const PageContentTypeSchema = z.enum(['markdown', 'artifact']);
export type PageContentType = z.infer<typeof PageContentTypeSchema>;

// User schema - minimal user information for page responses
export const PageUserSchema = z.object({
  _id: z.string(),
  id: z.string().optional(), // for compatibility
  username: z.string(),
  name: z.string(),
  email: UserEmailSchema,
  image: z.string().nullable().optional(),
  createdAt: z.string(),
  deleted: DeletedUserMarkerSchema,
});
export type PageUser = z.infer<typeof PageUserSchema>;

// TOC entry — derived from a revision body's headings, populated on
// save and (for older revisions) computed on the fly during read.
export const TocEntrySchema = z.object({
  level: z.number().int().min(1).max(6),
  text: z.string(),
  anchorId: z.string(),
});
export type TocEntryResponse = z.infer<typeof TocEntrySchema>;

// `[[Page]]` / `[[/path]]` / `[[Page|Display]]` / `[[Page#section]]`
// references extracted from the body. RFC-0002 Phase 2.
export const WikiLinkSchema = z.object({
  /** Verbatim source between the `[[` `]]` (no surrounding brackets). */
  raw: z.string(),
  /** Normalised target (left of the `|`, fragment trimmed for resolution). */
  target: z.string(),
  /** Optional pipe-aliased display text (right of the `|`). */
  displayText: z.string().optional(),
});
export type WikiLinkResponse = z.infer<typeof WikiLinkSchema>;

// `@username` references extracted from the body. Username is
// pre-validated to `[A-Za-z0-9_-]{1,64}` by the extractor.
export const MentionSchema = z.object({
  username: z.string(),
});
export type MentionResponse = z.infer<typeof MentionSchema>;

// Revision-bound metadata derived from the body. RFC-0002 Phase 2
// adds wikiLinks / mentions / codeBlockLanguages alongside `toc`.
export const RevisionMetaSchemaShape = z.object({
  toc: z.array(TocEntrySchema).optional(),
  wikiLinks: z.array(WikiLinkSchema).optional(),
  mentions: z.array(MentionSchema).optional(),
  codeBlockLanguages: z.array(z.string()).optional(),
  // feature-backlink-raw-space-metadata: raw destinations recovered by
  // `renderer/core/raw-space-links.ts` (`[label](/a b)` — a raw-space
  // absolute path CommonMark itself rejects as a link). Verbatim, NOT
  // decoded — `Backlink.createBySavedPage` runs the same
  // `stripFragmentAndQuery` -> `decodeLinkPath` pipeline the regex-based
  // extraction path uses. Mirrors `wikiLinks` above: pushed by the core
  // transform into `PipelineMetadata`, persisted verbatim on `revision.meta`.
  rawSpaceLinks: z.array(z.string()).optional(),
  // Path part (no query / fragment) of each relative link destination, as written;
  // `Backlink` resolves them against the page path.
  relativeLinks: z.array(z.string()).optional(),
});
export type RevisionMetaShape = z.infer<typeof RevisionMetaSchemaShape>;

// Revision schema - matches RevisionDocument
export const RevisionSchema = z.object({
  _id: z.string(),
  path: z.string(),
  body: z.string(),
  format: z.string().default('markdown'),
  author: PageUserSchema.nullable().optional(),
  createdAt: z.string(),
  // Present (`false`) only when the real save date is unknown and `createdAt` is a substitute.
  dateKnown: z.literal(false).optional(),
  meta: RevisionMetaSchemaShape.optional(),
  // RFC-0002 Phase 3 / RFC-0023: transformed mdast. Requests that
  // declare `X-Crowi-Ast-Version: 1` receive the typed envelope
  // (`{astVersion, root}`); everyone else (including the web,
  // permanently) receives the stored bare mdast `Root` verbatim and
  // unvalidated — see `schemas/rendered-ast.ts` for the full contract.
  // Only single-page detail (`getPage`), the listPages portal document
  // and single-revision detail (`getRevision`) emit it; list rows skip
  // it for payload weight.
  renderedAst: RenderedAstValueSchema.optional(),
  // RFC-0023 (design doc §14): identity of the served AST artifact —
  // `rendererVersion` for a verbatim stored AST, a per-response nonce
  // when the served tree differs from the stored one (pending-marker
  // retry / freshness-mismatch recompute). The web render memo keys on
  // `[revisionId, renderedAstArtifactKey]`.
  renderedAstArtifactKey: RenderedAstArtifactKeySchema.optional(),
  // RFC-0002 round 3.1: semver of the renderer pipeline that produced
  // `renderedAst`. The read path uses this to detect stale entries
  // (rebuilt by `renderer:rebuild` once RFC-0008 lands). Absent on
  // revisions saved before this field was introduced.
  rendererVersion: z.string().optional(),
  // RFC-0003 collaborative-save fields. All optional; v1.x revisions
  // emit none of them. See `packages/api/src/models/revision.ts` for
  // semantics. The list-page endpoint currently does not surface
  // these — they only appear on the Phase 5+ checkpoint Revisions
  // produced by Hocuspocus and on the single-revision detail route.
  parentRevisionId: z.string().nullable().optional(),
  type: RevisionTypeSchema.optional(),
  savedBy: z.union([z.string(), PageUserSchema]).nullable().optional(),
  contributors: z.array(z.union([z.string(), PageUserSchema])).optional(),
  message: z.string().optional(),
  // RFC-0010 — edit channel ('web' | 'oauth' | 'pat'); absent on
  // pre-RFC-0010 / collaborative / browser revisions.
  editVia: z.enum(['web', 'oauth', 'pat']).optional(),
  // RFC-0020 — body content discriminator, authoritative for this Revision.
  // Required on the wire; the serializer normalizes a missing stored value
  // to 'markdown' (legacy rows predate this field).
  contentType: PageContentTypeSchema,
});
export type Revision = z.infer<typeof RevisionSchema>;

// Revision as it appears on page-list rows: the body, derived meta and
// AST are not read from the database for list rows (the list view never
// renders them), so they are absent from the wire. Detail responses keep
// using `RevisionSchema`.
export const RevisionListRowSchema = RevisionSchema.omit({ body: true, meta: true, renderedAst: true, renderedAstArtifactKey: true });
export type RevisionListRow = z.infer<typeof RevisionListRowSchema>;

// Page extended data schema
export const PageExtendedSchema = z.record(z.string(), z.any()).optional();

const CALLER_ACCESS_DESCRIPTION =
  "The caller's access to this Page with the credential of this request. null means unknown: access could not be evaluated, and it is neither permission nor denial. Decide an operation by trying it.";

// Base page schema - matches PageDocument
export const PageSchema = z.object({
  _id: z.string(),
  path: z.string(),
  revision: z.union([z.string(), RevisionSchema]).optional(),
  redirectTo: z.string().nullable().optional(),
  status: PageStatusSchema.nullable().optional(),
  grant: z.number().optional(),
  grantedUsers: z.array(z.string()).optional(),
  creator: z.union([z.string(), PageUserSchema]).nullable().optional(),
  lastUpdateUser: z.union([z.string(), PageUserSchema]).nullable().optional(),
  commentCount: z.number().default(0),
  extended: PageExtendedSchema,
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  // RFC-0003 collaborative-edit fields. All optional; `null` is the
  // "no live state yet" value. Existing read endpoints (list /
  // detail) do not currently emit these — the contract is widened
  // here so Phase 5+ endpoints can return them without a contract
  // bump. `yjsState` is intentionally omitted from the contract:
  // the binary blob lives only inside Hocuspocus and never crosses
  // the HTTP API.
  currentRevision: z.string().nullable().optional(),
  yjsCheckpointAt: z.string().nullable().optional(),
  // dynamic fields
  latestRevision: z.string().optional(),
  // feature-page-relations-collections D-2 — Like / Seen are independent
  // relation collections now; the wire no longer carries the full liker
  // ID array (removed above), only these derived, viewer-scoped fields.
  // Required (not optional): every response path routes through
  // `populatePageRelationData` before serialising a Page, so these are
  // always present.
  likerCount: z.number().int().nonnegative(),
  seenUsersCount: z.number().int().nonnegative(),
  isLiked: z.boolean(),
  // RFC-0020 — denormalized list-view hint copied from the current
  // Revision's `contentType` on the same Page document write. Not an
  // independent authority: nested `revision.contentType` (when populated)
  // is what determines render behavior for that specific Revision.
  contentType: PageContentTypeSchema,
  // The caller's own access to this Page. Absent on responses that do not
  // evaluate it (mutations, bookmark/recent/profile lists). The read
  // responses (get / list / search) override this to required-nullable.
  access: PageCallerAccessSchema.nullable().optional().describe(CALLER_ACCESS_DESCRIPTION),
});
export type Page = z.infer<typeof PageSchema>;

// Read surfaces always carry the field; `null` is "could not be evaluated".
const requiredCallerAccess = { access: PageCallerAccessSchema.nullable().describe(CALLER_ACCESS_DESCRIPTION) };

// Page as it appears in list rows (page lists, search hits, bookmarks,
// recently viewed, profile): the latest revision carries no body.
export const PageListRowSchema = PageSchema.extend({
  revision: z.union([z.string(), RevisionListRowSchema]).optional(),
  backlinkCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .openapi({ description: 'Only on `path_prefix` listings: the number of backlinks from pages the caller may read with this credential.' }),
});
export type PageListRow = z.infer<typeof PageListRowSchema>;

// Read-only variants: the response always states the caller's access (or null).
export const PageWithCallerAccessSchema = PageSchema.extend(requiredCallerAccess);
export type PageWithCallerAccess = z.infer<typeof PageWithCallerAccessSchema>;
export const PageListRowWithCallerAccessSchema = PageListRowSchema.extend(requiredCallerAccess);
export type PageListRowWithCallerAccess = z.infer<typeof PageListRowWithCallerAccessSchema>;

// Page with populated revision - for detailed page responses
export const PageWithRevisionSchema = PageSchema.extend({
  revision: RevisionSchema,
  creator: PageUserSchema.nullable().optional(),
  lastUpdateUser: PageUserSchema.nullable().optional(),
});
export type PageWithRevision = z.infer<typeof PageWithRevisionSchema>;
export const PageWithRevisionAndCallerAccessSchema = PageWithRevisionSchema.extend(requiredCallerAccess);
export type PageWithRevisionAndCallerAccess = z.infer<typeof PageWithRevisionAndCallerAccessSchema>;

// Get page request schema - using query parameters
export const GetPageRequestSchema = z.object({
  path: z.string().optional(),
  page_id: z.string().optional(),
  revision_id: z.string().optional(),
});
export type GetPageRequest = z.infer<typeof GetPageRequestSchema>;

// Get one section of a page by the anchorId `revision.meta.toc` lists.
export const GetPageSectionRequestSchema = GetPageRequestSchema.extend({
  anchor: z.string().min(1),
});
export type GetPageSectionRequest = z.infer<typeof GetPageSectionRequestSchema>;

export const GetPageSectionResponseSchema = z.object({
  section: z.object({
    pageId: z.string(),
    path: z.string(),
    revisionId: z.string(),
    anchorId: z.string(),
    level: z.number().int().min(1).max(6),
    text: z.string(),
    body: z.string(),
  }),
});
export type GetPageSectionResponse = z.infer<typeof GetPageSectionResponseSchema>;

// Get page response schema
export const GetPageResponseSchema = z.object({
  page: PageWithRevisionAndCallerAccessSchema,
});
export type GetPageResponse = z.infer<typeof GetPageResponseSchema>;

export const ClaimPageLinkAccessBodySchema = z.object({
  page_id: z.string().regex(/^[0-9a-f]{24}$/i),
  /** The Page's access key from the share URL (`/<page_id>?access=<key>`). */
  access: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});

// feature-restricted-grant-share-banner Phase 1 — response for
// `claimPageLinkAccessRoute` (`POST /pages/link-access`). Reuses
// `PageWithRevisionSchema` (not the bare `PageResponseSchema` in
// `contracts/page.ts`) because the web hook returns the same
// `PageWithRevision` shape as `usePage`, and adds `granted`: whether *this*
// call just wrote the caller into `grantedUsers` (as opposed to a
// pass-through 200 for a page the caller already had access to — public /
// creator / already-granted).
export const ClaimPageLinkAccessResponseSchema = z.object({ page: PageWithRevisionSchema, granted: z.boolean() });
export type ClaimPageLinkAccessResponse = z.infer<typeof ClaimPageLinkAccessResponseSchema>;

// The page list enforces these on `limit` / `offset` only when `path_prefix`
// is set; the schema itself stays unbounded because callers without a prefix
// probe with `limit: 0`.
export const LIST_PAGES_PREFIX_LIMIT = { min: 1, max: 100 } as const;
export const LIST_PAGES_PREFIX_OFFSET = { min: 0, max: 2147483647 } as const;

// List pages request schema
export const ListPagesRequestSchema = z.object({
  path: z.string().optional(),
  user: z.string().optional(),
  limit: z.coerce.number().optional().default(50),
  offset: z.coerce.number().optional().default(0),
  // NOT `z.coerce.boolean()`: that uses JS `Boolean(v)`, so the string
  // `"false"` (which is how the web client serialises `false` on the
  // query string) coerces to `true`. That silently flipped
  // `include_deleted` on, which made the listing skip the draft/status
  // filter and leak other users' drafts. Parse the string explicitly so
  // only `"true"` / `true` is truthy; anything else (incl. `"false"`,
  // absent) is `false`.
  include_deleted: z
    .preprocess((v) => v === true || v === 'true' || v === '1', z.boolean())
    .optional()
    .default(false),
  // Sort field + direction for the listing. Defaults preserve the legacy
  // "newest-updated first" order so existing callers are unaffected.
  // `path` sorts alphabetically by full page path (≈ name order).
  sort: z.enum(['updatedAt', 'createdAt', 'path']).optional().default('updatedAt'),
  order: z.enum(['asc', 'desc']).optional().default('desc'),
  // When listing a portal path (`/foo/`), open the portal document at this
  // past revision so the catch-all can mirror `?revision_id=` on portals.
  // Only the `portalPage` is rewound — the child rows always reflect the
  // latest. Absent for normal listings.
  revision_id: z.string().optional(),
  path_prefix: z
    .string()
    .min(1)
    .startsWith('/')
    .optional()
    .describe(
      'Literal, case-sensitive prefix match on the stored page path (no regex, no trailing-slash or portal handling): `/team` matches `/team`, `/team/x` and `/teamwork`; `/team/` matches `/team/` and its descendants only. Lists the viewer-visible set across the whole wiki, so it cannot be combined with `path`, `user` or `revision_id`, and `include_deleted=true` is rejected. With a prefix, `limit` must be 1-100 and `offset` 0-2147483647 (400 otherwise).',
    ),
});
export type ListPagesRequest = z.infer<typeof ListPagesRequestSchema>;
export type ListPagesSort = ListPagesRequest['sort'];

// Pager schema
export const PagerSchema = z.object({
  prev: z.number().nullable(),
  next: z.number().nullable(),
  offset: z.number(),
});
export type Pager = z.infer<typeof PagerSchema>;

// List pages response schema
export const ListPagesResponseSchema = z.object({
  pages: z.array(PageListRowWithCallerAccessSchema),
  pager: PagerSchema,
  portalPage: PageWithCallerAccessSchema.nullable().optional(),
  // When listing a portal path (`/foo/`) that has NO portal document of
  // its own but a content page DOES live at the stripped path (`/foo`),
  // this carries that content page. The list view uses it to suppress the
  // "Create Portal" CTA and surface a "portalize this page" banner instead
  // (feature-update-pages-list-ux §4). Mutually exclusive with `portalPage`
  // — only set when `portalPage` is null. Absent / null for ordinary
  // listings.
  contentPage: PageWithCallerAccessSchema.nullable().optional(),
  // feature-profile-stats-and-page-total — the exact count of the viewer-
  // visible set `pages` pages from (i.e. matching `pages`' visibility
  // conditions, independent of `limit`/`offset`, and excluding whichever
  // ids `portalPage`/`contentPage` already removed from `pages`). Not part
  // of `PagerSchema` — mirrors `ListUsersResponseSchema.total`, a sibling
  // top-level field alongside `pager`.
  total: z.number(),
  // Whether the listed path itself holds a redirect stub the caller may
  // follow. A stub is never returned as `portalPage` / `contentPage`, so
  // this is what tells the list view the path is taken and must not offer
  // to create (or portalize into) it. Always a boolean: false for an absent
  // Page, a real Page, one the caller cannot read, and for listings that
  // have no portal (by creator, trash, no path).
  portalPathOccupied: z.boolean(),
  appliedPathPrefix: z
    .string()
    .optional()
    .describe('Present only on a successful `path_prefix` request: the exact prefix the server filtered with. Absent when no prefix was requested.'),
});
export type ListPagesResponse = z.infer<typeof ListPagesResponseSchema>;

// Sidebar hierarchy — the immediate child "directories" (next path
// segment) directly under a portal path, aggregated server-side. Backs
// the list-page / single-page sidebar tree. Unpaginated: a single
// portal's direct children are bounded enough to return whole, and the
// sidebar needs the *complete* set of first-level segments (a paginated
// /pages/list slice would drop segments past the page boundary).
export const PageChildSegmentSchema = z.object({
  // The bare segment name immediately under the queried path
  // (e.g. 'rfc' for /crowi/rfc/... when querying /crowi/).
  segment: z.string(),
  // Portal-style path for this segment (always trailing-slashed),
  // e.g. '/crowi/rfc/'. Drop the trailing slash for the page path when
  // the segment is a leaf page (see `isPage`).
  path: z.string(),
  // True when a real page is saved at the segment path itself
  // (e.g. `/crowi/rfc`, no trailing slash) — i.e. the segment is a
  // navigable page, not only an inferred directory.
  isPage: z.boolean(),
  // True when a real portal page is saved at `path` (→ compass icon).
  hasPortal: z.boolean(),
  // RFC-0020 — the kind of the page saved at the segment path itself
  // (→ artifact icon). Present only when `isPage` is true.
  contentType: PageContentTypeSchema.optional(),
  // Number of descendant content pages strictly under this segment
  // (excludes the segment's own page / portal docs). A rough "how much
  // lives here" hint; > 0 means the segment is an expandable directory.
  count: z.number(),
  // ISO8601 timestamp of the segment's representative page: the segment's
  // own page when `isPage` is true, otherwise the most-recently-updated
  // descendant (including the portal doc itself). `null` when no
  // representative page's timestamp could be derived. Optional so
  // existing clients (web SidebarTree) that don't read it keep working
  // unchanged — additive contract extension, feature-child-segments-metadata.
  lastUpdatedAt: z.string().nullable().optional(),
  // The representative page's last updater (same page as `lastUpdatedAt`
  // above). `null` when the updater can't be resolved (e.g. a deleted
  // user, or legacy rows predating `lastUpdateUser`).
  updater: PageUserSchema.nullable().optional(),
  // The caller's access to the page saved at the segment path itself, and to
  // the portal saved at `path`. null when there is no such page (a directory
  // inferred from descendants) or access could not be evaluated: unknown,
  // neither permission nor denial. A descendant's level is never reused.
  pageAccess: PageCallerAccessSchema.nullable().describe(CALLER_ACCESS_DESCRIPTION),
  portalAccess: PageCallerAccessSchema.nullable().describe(CALLER_ACCESS_DESCRIPTION),
});
export type PageChildSegment = z.infer<typeof PageChildSegmentSchema>;

// List page children request schema
export const ListPageChildrenRequestSchema = z.object({
  // Portal path to list children of. Trailing slash optional — the
  // handler normalises it. '/' lists the top-level segments.
  path: z.string(),
  // How many levels below `path` to return (default 1 — immediate children
  // only, the original behaviour). The server scans the whole subtree
  // either way, so a deeper request costs no extra query; it only widens
  // what is grouped into the response. The sidebar asks for 2 at a
  // `YYYY/MM/` node so it can open every day of the month at once.
  depth: z.coerce.number().int().min(1).max(2).optional(),
});
export type ListPageChildrenRequest = z.infer<typeof ListPageChildrenRequestSchema>;

// List page children response schema
export const ListPageChildrenResponseSchema = z.object({
  // Depth-first, siblings sorted alphabetically by segment — so a node is
  // immediately followed by its own subtree. With the default `depth` of 1
  // this is simply the alphabetical first-level listing. Deeper levels are
  // NOT nested: every row sits in this one flat array and carries its full
  // `path`, which is what places it in the tree.
  children: z.array(PageChildSegmentSchema),
});
export type ListPageChildrenResponse = z.infer<typeof ListPageChildrenResponseSchema>;

// Create page request schema. `grant` is the new Page's initial visibility, written together with the
// first insert; an unknown key is refused rather than dropped.
export const CreatePageRequestSchema = z
  .object({
    path: z.string(),
    body: z.string(),
    grant: z.number().optional(),
  })
  .strict();
export type CreatePageRequest = z.infer<typeof CreatePageRequestSchema>;

// Update page request schema. A body update never changes visibility: an existing Page's grant changes
// only through `PUT /pages/grant`, so `grant` (or any other unknown key) here is refused.
export const UpdatePageRequestSchema = z
  .object({
    page_id: z.string(),
    body: z.string(),
    revision_id: z.string().optional(),
  })
  .strict();
export type UpdatePageRequest = z.infer<typeof UpdatePageRequestSchema>;

// Revert-to-revision request schema
//
// Restore a page's body to one of its past revisions by stacking that
// body as a NEW revision on top of the current latest (non-destructive —
// the whole history is preserved). `revision_id` is the past revision to
// revert TO; there is no base/optimistic-lock field because the revert is
// always applied on top of the server-side latest (see the handler).
export const RevertToRevisionRequestSchema = z.object({
  page_id: z.string(),
  revision_id: z.string(),
});
export type RevertToRevisionRequest = z.infer<typeof RevertToRevisionRequestSchema>;

// Set page grant request schema
//
// A lightweight grant-only update. Unlike `updatePage` this does NOT
// push a new revision — it only mutates `page.grant` / `grantedUsers`
// (the visibility command). Used by the editor's grant (visibility)
// selector so changing a page's visibility never produces a no-op
// revision in the history.
export const SetPageGrantRequestSchema = z.object({
  page_id: z.string(),
  grant: z.number().int(),
});
export type SetPageGrantRequest = z.infer<typeof SetPageGrantRequestSchema>;

// ---------------------------------------------------------------------------------------------
// RFC-0026 path operations: preview, the move strategy and the confirmations an execute carries.
// ---------------------------------------------------------------------------------------------

/** How a move that changes its permission scope treats the moved Pages: follow the destination, or keep the root's own grants. */
export const MoveStrategySchema = z.enum(['adopt-destination', 'keep-original']).openapi('MoveStrategy');
export type MoveStrategy = z.infer<typeof MoveStrategySchema>;

/** Why a policy change needs a destructive confirmation. Shared with the page policy commands. */
export const HierarchyDestructiveReasonSchema = z.enum(['no-actionable-manager', 'predecessor-unreadable', 'root-everyone-lowered']);
export type HierarchyDestructiveReason = z.infer<typeof HierarchyDestructiveReasonSchema>;

/**
 * The optional inputs every path-operation execute accepts. Under model authority they carry what the preview
 * returned (its token, the strategy chosen, the scope and destructive confirmations); under legacy authority they
 * are ignored and the request behaves as it always did. A changed value is a different request: send it with a new
 * Idempotency-Key.
 */
const hierarchyExecuteFields = {
  previewToken: z.string().max(512).optional(),
  scopeConfirmationDigest: z.string().max(512).optional(),
  confirmDestructive: z.boolean().optional(),
  confirmationDigest: z.string().max(512).optional(),
  confirmationReason: HierarchyDestructiveReasonSchema.optional(),
};

export const HierarchyExecuteFieldsSchema = z.object(hierarchyExecuteFields);
export type HierarchyExecuteFields = z.infer<typeof HierarchyExecuteFieldsSchema>;

// Rename page request schema
export const RenamePageRequestSchema = z.object({
  page_id: z.string(),
  new_path: z.string(),
  revision_id: z.string().optional(),
  create_redirect: z.boolean().optional(),
  // When true, rename the page together with its whole (grant-visible)
  // descendant subtree (renameTree) instead of just the single page.
  // Defaults to false — the single-page rename behaviour.
  include_descendants: z.boolean().optional(),
  strategy: MoveStrategySchema.optional(),
  ...hierarchyExecuteFields,
});
export type RenamePageRequest = z.infer<typeof RenamePageRequestSchema>;

// Rename page response schema
//
// Shared by single-page and subtree renames. `renamed_count` is the number
// of pages whose path was rewritten (1 for a single rename, root + descendants
// for a subtree). `partial` is set when a subtree rename failed midway —
// best-effort / non-transactional, so some pages may already have moved.
export const RenamePageResponseSchema = z.object({
  page: PageSchema,
  renamed_count: z.number(),
});
export type RenamePageResponse = z.infer<typeof RenamePageResponseSchema>;

/** The message of a `PAGE_RENAME_TREE_FAILED` refusal for a move of more pages than one move takes; it names no path. */
export const MOVE_TOO_MANY_PAGES_MESSAGE = 'Too many pages to move at once.';

// Structured 400 returned when a subtree rename (include_descendants:true)
// cannot proceed because one or more destination paths collide or are not a
// creatable name. `conflicts` tells the client which path failed and why
// (i18n keys from Page.checkPagesRenamable, e.g.
// 'rename_tree.error.already_exists' / 'rename_tree.error.can_not_use_this_name').
export const RenameTreeErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_RENAME_TREE_FAILED'),
    message: z.string(),
    conflicts: z.array(
      z.object({
        path: z.string(),
        reasons: z.array(z.string()),
      }),
    ),
    // True when the failure happened after some pages were already moved
    // (non-transactional best-effort). When omitted/false the failure was
    // detected up-front and nothing was moved.
    partial: z.boolean().optional(),
  }),
});
export type RenameTreeError = z.infer<typeof RenameTreeErrorSchema>;

// Rename-subtree request schema
//
// Moves a whole subtree by *path* rather than by page_id — used to rename a
// portal-less list page (a folder like `/foo/bar/` that has descendants but no
// page document of its own, so there is no page_id / revision to key on).
// Always a subtree move: every grant-visible page under `old_path` is rewritten
// to sit under `new_path`.
export const RenameSubtreeRequestSchema = z.object({
  old_path: z.string(),
  new_path: z.string(),
  create_redirect: z.boolean().optional(),
  strategy: MoveStrategySchema.optional(),
  ...hierarchyExecuteFields,
});
export type RenameSubtreeRequest = z.infer<typeof RenameSubtreeRequestSchema>;

/**
 * `POST /pages/move-preview`: exactly one of the two move forms — a Page by id, or a portal-less folder by path.
 * Both forms are strict, so a body naming both (or neither) source fails validation. `create_redirect` and
 * `include_descendants` are normalised the same way the execute does: an omitted `create_redirect` is false, an
 * omitted `include_descendants` is false for the id form, and the path form always moves the whole subtree.
 */
export const MovePagePreviewRequestSchema = z.union([
  z
    .object({
      page_id: z.string(),
      new_path: z.string(),
      include_descendants: z.boolean().optional(),
      create_redirect: z.boolean().optional(),
      strategy: MoveStrategySchema.optional(),
    })
    .strict(),
  z
    .object({
      old_path: z.string(),
      new_path: z.string(),
      create_redirect: z.boolean().optional(),
      strategy: MoveStrategySchema.optional(),
    })
    .strict(),
]);
export type MovePagePreviewRequest = z.infer<typeof MovePagePreviewRequestSchema>;

/** `POST /pages/trash-preview` and `POST /pages/restore-preview`: the Page alone. A restore goes back to the path it was trashed from. */
export const PageIdPreviewRequestSchema = z.object({ page_id: z.string() }).strict();
export type PageIdPreviewRequest = z.infer<typeof PageIdPreviewRequestSchema>;

const nonNegativeCount = z.number().int().nonnegative();

/**
 * What a path operation would do, as far as the caller may see. Counts cover only Pages the caller can read;
 * a hidden Page never contributes an id, a path or a count. `previewToken` binds an execute to exactly what was
 * previewed (model authority only). Under legacy authority the preview is informational and nothing is required.
 */
export const MovePreviewSchema = z
  .object({
    mode: z.enum(['legacy', 'model']),
    sameScope: z.boolean(),
    visiblePageCount: nonNegativeCount,
    visibleAnchorCount: nonNegativeCount,
    canExecute: z.boolean(),
    allowedStrategies: z.array(
      z
        .object({
          strategy: MoveStrategySchema,
          allowed: z.boolean(),
          reason: z.enum(['root-page-required']).nullable(),
        })
        .strict(),
    ),
    previewToken: z.string().nullable(),
    effects: z.array(
      z
        .object({
          kind: z.enum(['source-remainder', 'destination-absorption', 'restore-self', 'flatten']),
          visiblePageCount: nonNegativeCount,
        })
        .strict(),
    ),
    confirmation: z
      .object({
        scopeEffect: z.object({ digest: z.string() }).strict().optional(),
        destructive: z.object({ digest: z.string(), reason: HierarchyDestructiveReasonSchema }).strict().optional(),
      })
      .strict(),
  })
  .strict()
  .openapi('MovePreview');
export type MovePreview = z.infer<typeof MovePreviewSchema>;

/**
 * `POST /pages/batch-moves*`: one request moves many Pages by a mapping table. Only moves that change nobody's access
 * are accepted. The schema is strict about unknown fields only: how many entries there are and which source an entry
 * names are answered by the planner as `BATCH_MOVE_ENTRY_INVALID`, not as a generic validation error.
 */
export const BatchMoveEntrySchema = z
  .object({
    page_id: z.string().optional(),
    from_path: z.string().optional(),
    to_path: z.string(),
    include_descendants: z.boolean().optional(),
    create_redirect: z.boolean().optional(),
  })
  .strict()
  .openapi('BatchMoveEntry');
export type BatchMoveEntry = z.infer<typeof BatchMoveEntrySchema>;

export const BatchMovePreviewRequestSchema = z.object({ moves: z.array(BatchMoveEntrySchema) }).strict();
export type BatchMovePreviewRequest = z.infer<typeof BatchMovePreviewRequestSchema>;

export const BatchMoveExecuteRequestSchema = z.object({ moves: z.array(BatchMoveEntrySchema), previewToken: z.string() }).strict();
export type BatchMoveExecuteRequest = z.infer<typeof BatchMoveExecuteRequestSchema>;

/** The fixed message of every batch-move code. Clients branch on the code, never on the message. */
export const BATCH_MOVE_CONFLICT_MESSAGES = {
  BATCH_MOVE_ENTRY_INVALID: 'Each entry needs exactly one of page_id or from_path, and a request takes 1 to 100 entries.',
  BATCH_MOVE_TOO_LARGE: 'This batch moves more than 500 pages. Split it into smaller batches.',
  BATCH_MOVE_PAGE_NOT_FOUND: 'Page not found.',
  BATCH_MOVE_NOT_PERMITTED: 'You are not permitted to move this page to this destination.',
  BATCH_MOVE_POLICY_UNUSABLE: 'Hierarchy policy is unavailable.',
  BATCH_MOVE_ACCESS_CHANGE:
    'This move would change who can read or edit a page. Move this entry on its own with the single-page move, which previews the access change.',
  BATCH_MOVE_DUPLICATE_SOURCE: 'Two entries name the same source. Keep one of them.',
  BATCH_MOVE_OVERLAPPING_RULE: 'Two entries cover some of the same pages. Split them into separate batches.',
  BATCH_MOVE_DESTINATION_IN_SOURCE: 'The destination is inside the page or folder being moved.',
  BATCH_MOVE_DUPLICATE_DESTINATION: 'Two pages would end up at the same path.',
  BATCH_MOVE_REDIRECT_COLLISION: 'A redirect left behind would sit at the same path as another destination or redirect.',
  BATCH_MOVE_INVALID_NAME: 'A page cannot be moved from or to this path name.',
  BATCH_MOVE_DESTINATION_TWIN: 'A page whose path differs only by a trailing slash exists at the destination.',
  BATCH_MOVE_DESTINATION_OCCUPIED: 'A page that this batch does not move already exists at the destination.',
  BATCH_MOVE_CYCLE: 'These entries form a cycle, such as a swap. Move one page to a temporary path in a first batch, then to its final path in a second.',
} as const;
export type BatchMoveConflictCode = keyof typeof BATCH_MOVE_CONFLICT_MESSAGES;
export const BATCH_MOVE_CONFLICT_CODES = Object.keys(BATCH_MOVE_CONFLICT_MESSAGES) as [BatchMoveConflictCode, ...BatchMoveConflictCode[]];

/** Returned by every preview, whether or not the folders hold Pages the caller cannot read. */
export const BATCH_MOVE_HIDDEN_PAGES_NOTICE = 'If a folder you are moving contains pages that are not shown to you, they are moved with it.';

export const BatchMoveConflictSchema = z
  .object({
    code: z.enum(BATCH_MOVE_CONFLICT_CODES),
    entryIndexes: z.array(nonNegativeCount),
    path: z.string().nullable(),
    message: z.string(),
  })
  .strict()
  .openapi('BatchMoveConflict');
export type BatchMoveConflict = z.infer<typeof BatchMoveConflictSchema>;

export const BatchMoveEntryPreviewSchema = z
  .object({
    index: nonNegativeCount,
    source: z.object({ pageId: z.string().nullable(), path: z.string().nullable() }).strict(),
    toPath: z.string(),
    includeDescendants: z.boolean(),
    createRedirect: z.boolean(),
    pageCount: nonNegativeCount,
    redirectPaths: z.array(z.string()),
  })
  .strict()
  .openapi('BatchMoveEntryPreview');
export type BatchMoveEntryPreview = z.infer<typeof BatchMoveEntryPreviewSchema>;

export const BatchMovePreviewSchema = z
  .object({
    notice: z.string(),
    canExecute: z.boolean(),
    previewToken: z.string().nullable(),
    accessChange: z.literal('none').nullable(),
    limits: z.object({ maxEntries: nonNegativeCount, maxPages: nonNegativeCount, entries: nonNegativeCount, pages: nonNegativeCount }).strict(),
    entries: z.array(BatchMoveEntryPreviewSchema),
    conflicts: z.array(BatchMoveConflictSchema),
  })
  .strict()
  .openapi('BatchMovePreview');
export type BatchMovePreview = z.infer<typeof BatchMovePreviewSchema>;

/** 202: not a success. Resend the same body with the same key; `retryAt` is the earliest useful time, null for now. */
export const BatchMovePendingSchema = z
  .object({
    outcome: z.literal('pending'),
    operationId: z.string(),
    retryAt: z.string().nullable(),
  })
  .strict()
  .openapi('BatchMovePending');
export type BatchMovePending = z.infer<typeof BatchMovePendingSchema>;

export const BatchMoveResultSchema = z
  .object({
    outcome: z.literal('succeeded'),
    operationId: z.string(),
    accessChange: z.literal('none'),
    counts: z.object({ entries: nonNegativeCount, pages: nonNegativeCount, moved: nonNegativeCount, redirects: nonNegativeCount }).strict(),
    entries: z.array(
      z
        .object({
          index: nonNegativeCount,
          fromPath: z.string(),
          toPath: z.string(),
          pageCount: nonNegativeCount,
          redirectPaths: z.array(z.string()),
        })
        .strict(),
    ),
  })
  .strict()
  .openapi('BatchMoveResult');
export type BatchMoveResult = z.infer<typeof BatchMoveResultSchema>;

export const BatchMoveStatusSchema = z
  .object({
    operationId: z.string(),
    state: z.enum(['pending', 'succeeded', 'failed']),
    counts: z
      .object({
        entries: nonNegativeCount,
        pages: nonNegativeCount,
        sealed: nonNegativeCount,
        moved: nonNegativeCount,
        released: nonNegativeCount,
        redirects: nonNegativeCount,
      })
      .strict(),
    blocked: z.object({ code: z.string() }).strict().nullable(),
    resumable: z.boolean(),
    undoable: z.boolean(),
  })
  .strict()
  .openapi('BatchMoveStatus');
export type BatchMoveStatus = z.infer<typeof BatchMoveStatusSchema>;

/** 400 bodies the planner raises before it lists any conflict. */
export const BatchMoveBadRequestErrorSchema = z
  .object({
    error: z
      .object({
        code: z.enum(['BATCH_MOVE_ENTRY_INVALID', 'BATCH_MOVE_TOO_LARGE']),
        message: z.string(),
      })
      .strict(),
  })
  .strict();

/** 202: an accepted path operation that did not finish in this request. Resend the same body with the same key to continue. Not a success. */
export const HierarchyPendingResponseSchema = z
  .object({
    outcome: z.literal('pending'),
    operationId: z.string(),
  })
  .strict()
  .openapi('HierarchyPending');
export type HierarchyPendingResponse = z.infer<typeof HierarchyPendingResponseSchema>;

const fixedConflict = <C extends string, M extends string>(code: C, message: M) =>
  z.object({ error: z.object({ code: z.literal(code), message: z.literal(message) }).strict() }).strict();

/**
 * `GET /pages/batch-moves/{operationId}/reverse`: the mapping table that moves a finished batch back, read-only. The
 * caller previews and executes `moves` like any other table.
 */

/** How many entries one batch (and so one reverse table) takes. */
export const BATCH_MOVE_MAX_ENTRIES = 100;

export const BATCH_MOVE_REVERSE_MESSAGES = {
  TOP_PAGE_NOT_THERE: 'The top page of this folder is no longer where the batch put it, so only the pages still in place are returned, one by one.',
  OTHER_PAGES_INSIDE:
    'Other pages, possibly including pages you cannot see, are also under the new path, so only the pages this batch moved are returned, one by one. Everything else stays.',
  RETURNS_BELOW_ITSELF:
    'This entry moved a folder up one or more levels, so its pages are returned one by one. A page that would return below its own path has to be moved on its own.',
  NOTHING_TO_RETURN: 'No page of this entry can be returned with this table. See the reason given for each page.',
} as const;
export type BatchMoveReverseReason = keyof typeof BATCH_MOVE_REVERSE_MESSAGES;
const BATCH_MOVE_REVERSE_REASONS = Object.keys(BATCH_MOVE_REVERSE_MESSAGES) as [BatchMoveReverseReason, ...BatchMoveReverseReason[]];

/** Returned with every table, whether or not any page was left out of it. */
export const BATCH_MOVE_REVERSE_NOTICE =
  'Pages that no longer exist or that you cannot see are not listed here. They may stay at the new path, or move together with their folder. Up to 501 newly created pages are listed per folder. Preview the table to check the move limit.';

export const BATCH_MOVE_NOT_FINISHED_MESSAGE =
  'This batch has not finished yet. Continue it with the same request and Idempotency-Key, or ask an administrator to repair it, then try again.';

export const BatchMoveNotFinishedErrorSchema = fixedConflict('BATCH_MOVE_NOT_FINISHED', BATCH_MOVE_NOT_FINISHED_MESSAGE);

export const BatchMoveReverseEntrySchema = z
  .object({
    index: nonNegativeCount,
    fromPath: z.string(),
    toPath: z.string(),
    form: z.enum(['folder', 'pages', 'left-out']),
    reason: z.enum(BATCH_MOVE_REVERSE_REASONS).nullable(),
    message: z.string().nullable(),
    moveIndexes: z.array(nonNegativeCount),
    remaining: nonNegativeCount,
    pageCount: nonNegativeCount,
    comesAlong: z.array(z.object({ path: z.string(), returnsTo: z.string() }).strict()),
    renamedInside: z.array(z.object({ path: z.string(), originalPath: z.string(), returnsTo: z.string() }).strict()),
    notReturned: z.array(
      z
        .object({
          path: z.string(),
          originalPath: z.string(),
          reason: z.enum(['MOVED_AWAY', 'TRASHED', 'ALREADY_BACK', 'RETURNS_BELOW_ITSELF', 'OWN_ACCESS_AREA', 'TOO_MANY_TO_SWAP']),
        })
        .strict(),
    ),
  })
  .strict()
  .openapi('BatchMoveReverseEntry');
export type BatchMoveReverseEntry = z.infer<typeof BatchMoveReverseEntrySchema>;

export const BatchMoveReverseSchema = z
  .object({
    operationId: z.string(),
    notice: z.string(),
    state: z.enum(['succeeded', 'failed']),
    moves: z.array(BatchMoveEntrySchema).max(BATCH_MOVE_MAX_ENTRIES),
    remaining: nonNegativeCount,
    entries: z.array(BatchMoveReverseEntrySchema),
  })
  .strict()
  .openapi('BatchMoveReverse');
export type BatchMoveReverse = z.infer<typeof BatchMoveReverseSchema>;

export const HierarchyBusyErrorSchema = fixedConflict('AUTHORIZATION_OPERATION_IN_PROGRESS', 'Another authorization operation is in progress');
export const PolicyModelRequiredErrorSchema = fixedConflict('POLICY_MODEL_REQUIRED', 'Page access policies are not in effect on this server yet');
export const HierarchyPolicyUnusableErrorSchema = fixedConflict('POLICY_UNUSABLE', 'Hierarchy policy is unavailable');
export const PreviewStaleErrorSchema = fixedConflict('PREVIEW_STALE', 'Move preview is stale');
export const PolicyChoiceRequiredErrorSchema = fixedConflict('POLICY_CHOICE_REQUIRED', 'A permitted move strategy is required');
export const HierarchyPolicyInUseErrorSchema = fixedConflict('POLICY_IN_USE', 'Page policy is still in use');
/** A Page would land at the top page `/` keeping (or being given) a policy of its own; `/` always follows the root policy. */
export const RootPageFollowsDefaultErrorSchema = fixedConflict(
  'ROOT_PAGE_FOLLOWS_DEFAULT',
  'The top page follows the wiki-wide default and cannot hold its own policy',
);
export const OperationIdentityConflictErrorSchema = fixedConflict('OPERATION_IDENTITY_CONFLICT', 'Operation identity is ambiguous');

export const HierarchyConfirmationRequiredErrorSchema = z
  .object({
    error: z
      .object({
        code: z.literal('HIERARCHY_CONFIRMATION_REQUIRED'),
        message: z.literal('Hierarchy confirmation is required'),
        details: z.object({ digest: z.string() }).strict(),
      })
      .strict(),
  })
  .strict();

export const HierarchyDestructiveConfirmationRequiredErrorSchema = z
  .object({
    error: z
      .object({
        code: z.literal('DESTRUCTIVE_CONFIRMATION_REQUIRED'),
        message: z.literal('Destructive confirmation is required'),
        details: z.object({ digest: z.string(), reason: HierarchyDestructiveReasonSchema }).strict(),
      })
      .strict(),
  })
  .strict();

export type HierarchyConfirmationRequiredError = z.infer<typeof HierarchyConfirmationRequiredErrorSchema>;
export type HierarchyDestructiveConfirmationRequiredError = z.infer<typeof HierarchyDestructiveConfirmationRequiredErrorSchema>;

/** The fixed messages of the path-operation conflicts, by code. Clients branch on the code, never on the message. */
export const HIERARCHY_CONFLICT_MESSAGES = {
  AUTHORIZATION_OPERATION_IN_PROGRESS: 'Another authorization operation is in progress',
  POLICY_UNUSABLE: 'Hierarchy policy is unavailable',
  PREVIEW_STALE: 'Move preview is stale',
  POLICY_CHOICE_REQUIRED: 'A permitted move strategy is required',
  HIERARCHY_CONFIRMATION_REQUIRED: 'Hierarchy confirmation is required',
  DESTRUCTIVE_CONFIRMATION_REQUIRED: 'Destructive confirmation is required',
  POLICY_IN_USE: 'Page policy is still in use',
  OPERATION_IDENTITY_CONFLICT: 'Operation identity is ambiguous',
  ROOT_PAGE_FOLLOWS_DEFAULT: 'The top page follows the wiki-wide default and cannot hold its own policy',
} as const;
export type HierarchyConflictCode = keyof typeof HIERARCHY_CONFLICT_MESSAGES;

/** B: refusals before any operation exists. */
export const HierarchyBeforeOperationConflictSchema = z.union([
  HierarchyBusyErrorSchema,
  HierarchyPolicyUnusableErrorSchema,
  RootPageFollowsDefaultErrorSchema,
]);
/** X: B, or a key that names both an old history operation and an authorization operation. */
export const HierarchyIdentityConflictSchema = z.union([HierarchyBeforeOperationConflictSchema, OperationIdentityConflictErrorSchema]);
/** L: X, or a stale preview or a missing scope confirmation. */
export const HierarchyPreviewConflictSchema = z.union([HierarchyIdentityConflictSchema, PreviewStaleErrorSchema, HierarchyConfirmationRequiredErrorSchema]);
/** M: L, or a missing strategy choice or a missing destructive confirmation. */
export const HierarchyMoveConflictSchema = z.union([
  HierarchyPreviewConflictSchema,
  PolicyChoiceRequiredErrorSchema,
  HierarchyDestructiveConfirmationRequiredErrorSchema,
]);

// Rename-subtree response — how many pages were rewritten. There is no root
// page to return (the folder had none), so the client navigates to the new
// folder path itself.
export const RenameSubtreeResponseSchema = z.object({
  renamed_count: z.number(),
});
export type RenameSubtreeResponse = z.infer<typeof RenameSubtreeResponseSchema>;

// Error response schemas
export const PageNotFoundErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_NOT_FOUND'),
    message: z.literal('Page not found'),
  }),
});

export const PageSectionNotFoundErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_SECTION_NOT_FOUND'),
    message: z.literal('Section not found'),
  }),
});

export const PageContentTypeUnsupportedErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_CONTENT_TYPE_UNSUPPORTED'),
    message: z.literal('Sections are not available for artifact (HTML) pages'),
  }),
});

export const PageNotGrantedErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_NOT_GRANTED'),
    message: z.literal('Page is not granted for the user'),
  }),
});

/**
 * A shared URL whose link no longer works (a stale key, or the Page no longer shares by link), answered only to a
 * caller the Page's existence is already known to.
 */
export const PageLinkShareUnavailableErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_LINK_SHARE_UNAVAILABLE'),
    message: z.literal('This shared link is no longer available'),
  }),
});

/**
 * What a readable-but-not-writable refusal tells the caller: the level the write needs. Taken from the same table the
 * route guards read, so the advertised level and the enforced level cannot drift.
 */
export const PageWriteRefusalDetailsSchema = z.object({
  requiredLevel: z.literal(PAGE_OPERATION_REQUIREMENTS.editContent.level),
});

/** 403 of a content write by a caller who can already read the Page. A distinct schema: the read refusal above stays code/message-only. */
export const PageWriteNotGrantedErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_NOT_GRANTED'),
    message: z.literal('Page is not granted for the user'),
    details: PageWriteRefusalDetailsSchema,
  }),
});

export const PageRevisionErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_REVISION_ERROR'),
    message: z.string(),
  }),
});

// The write overlaps edits someone has typed into the page and not saved: nothing was changed. Reading the page does
// not show those edits. `details`, when present, names the lines of revision `revisionId` that hold them: send the change
// again without touching those lines or inserting between them, or wait until they are saved. Without `details`, read
// the page and retry.
export const PageLiveEditConflictErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_LIVE_EDIT_CONFLICT'),
    message: z.string(),
    details: z
      .object({
        revisionId: z.string(),
        // Numbered from 1, both ends included; at most 20 runs, `truncated` when there were more.
        avoidLines: z.array(z.object({ start: z.number().int(), end: z.number().int() })),
        truncated: z.boolean(),
      })
      .optional(),
  }),
});

// The write reached the document being edited, but no revision was saved. Sending the same request again saves it
// without applying it twice.
export const PageLiveWriteNotSavedErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_LIVE_WRITE_NOT_SAVED'),
    message: z.string(),
  }),
});

// RFC-0020 — the closed set of reasons `ingestHtmlArtifact` (packages/api's
// artifact/ingest.ts) can reject a write with, plus the discriminator /
// delivery-configuration reasons the write-path and delivery-policy leaves
// add. This tuple is the single source of truth: `ingest.ts` imports the
// type rather than redeclaring it, because `@crowi/api-contract` cannot
// import from `@crowi/api` (the dependency runs the other way) so the HTTP
// contract's union can only live here.
export const ARTIFACT_INGEST_REJECTION_REASONS = [
  'BODY_TOO_LARGE',
  'DOM_LIMIT_EXCEEDED',
  'HTML_PARSE_ERROR',
  'DOCTYPE_INVALID',
  'DOCUMENT_STRUCTURE_INVALID',
  'ELEMENT_FORBIDDEN',
  'INLINE_CODE_CONTENT_INVALID',
  'ATTRIBUTE_FORBIDDEN',
  'META_FORBIDDEN',
  'EXTERNAL_REFERENCE',
  'FONT_REFERENCE_FORBIDDEN',
  'SCRIPT_TYPE_FORBIDDEN',
  'MODULE_SPECIFIER_FORBIDDEN',
  'CSS_PARSE_ERROR',
  'CSS_AT_RULE_FORBIDDEN',
  'CSS_FUNCTION_FORBIDDEN',
  'CSS_STRING_ARGUMENT_FORBIDDEN',
  'URL_FORBIDDEN',
  'CSS_VALUE_NODE_LIMIT_EXCEEDED',
  'CSS_VALUE_DEPTH_EXCEEDED',
  'CSS_SOURCE_TOO_LARGE',
  'NORMALIZER_MARKER_INVALID',
  'NORMALIZATION_NOT_IDEMPOTENT',
  'CONTENT_TYPE_INVALID',
  'CONTENT_TYPE_CONFLICT',
  'ARTIFACT_DELIVERY_NOT_CONFIGURED',
] as const;
export const ArtifactIngestRejectionReasonSchema = z.enum(ARTIFACT_INGEST_REJECTION_REASONS);
export type ArtifactIngestRejectionReason = z.infer<typeof ArtifactIngestRejectionReasonSchema>;

/**
 * Closed set of fixed diagnostics an artifact author can act on without the
 * rejected value being echoed back. Each maps to a fixed correction message.
 */
export const ARTIFACT_DIAGNOSTIC_CODES = [
  'PAGE_LINK_QUERY',
  'PAGE_LINK_PERCENT_ENCODING',
  'PAGE_LINK_RESERVED_ROUTE',
  'PAGE_LINK_INVALID',
  'PAGE_LINK_CONTEXT_FORBIDDEN',
  'RESOURCE_REFERENCE_FORBIDDEN',
] as const;
export const ArtifactDiagnosticCodeSchema = z.enum(ARTIFACT_DIAGNOSTIC_CODES);
export type ArtifactDiagnosticCode = z.infer<typeof ArtifactDiagnosticCodeSchema>;

/**
 * RFC-0020 — the write-only content-type declaration for POST/PUT `/pages`.
 * Deliberately `z.string().optional()` rather than an enum: OpenAPIHono's
 * shared `defaultHook` (`packages/api/src/hono/middleware/default-hook.ts`)
 * collapses request-validation failures into a generic `VALIDATION_ERROR`
 * that cannot carry a `reason` / `ruleId`, so an invalid value must reach
 * the handler's own AI-D01 check (`readArtifactContentTypeDeclaration`)
 * instead of failing schema validation. `revertToRevisionRoute` does not
 * declare this header — a revert always uses the target Revision's own
 * `contentType`.
 */
export const ArtifactContentTypeHeaderSchema = z.object({
  'x-crowi-page-content-type': z.string().optional(),
});

/**
 * RFC-0020 — the structured rejection envelope create/update/revert return
 * for both `ingestHtmlArtifact` rule violations (`AI-R*`, 400/413) and the
 * write-path's own discriminator / delivery-configuration checks (`AI-D01`
 * header declaration, `AI-D02` kind conflict, `AI-D03` delivery not
 * configured). `reason` is the closed `ARTIFACT_INGEST_REJECTION_REASONS`
 * union above; `message` is a fixed per-reason string (never a parser/
 * library message or author content); `target` is an optional bounded
 * identifier (offending tag/attribute/rule name), never a value/URL/source
 * excerpt; `diagnosticCode` is an optional fixed classification of the
 * rejection (see `ARTIFACT_DIAGNOSTIC_CODES`).
 */
export const ArtifactWriteRejectionSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('ARTIFACT_WRITE_REJECTED'),
    reason: ArtifactIngestRejectionReasonSchema,
    ruleId: z.string().regex(/^AI-(R\d{2}[a-c]?|D0[1-3])$/),
    diagnosticCode: ArtifactDiagnosticCodeSchema.optional(),
    message: z.string(),
    target: z.string().optional(),
  }),
});
export type ArtifactWriteRejection = z.infer<typeof ArtifactWriteRejectionSchema>;

/**
 * RFC-0021 §5.3 — the `Idempotency-Key` a history-producing command requires:
 * 16-128 URL-safe characters. Lives here rather than beside the Mongoose model
 * because the dependency runs api -> api-contract, so the contract cannot
 * import it back from `@crowi/api`.
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * RFC-0021 error shapes of the history-producing commands; each route adds the
 * ones it can answer to its response union.
 */
export const IdempotencyKeyRequiredErrorSchema = z.object({
  error: z.object({
    code: z.literal('IDEMPOTENCY_KEY_REQUIRED'),
    message: z.string(),
  }),
});

export const IdempotencyKeyConflictErrorSchema = z.object({
  error: z.object({
    code: z.literal('IDEMPOTENCY_KEY_CONFLICT'),
    message: z.string(),
  }),
});

export const PageTransitionInProgressErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_TRANSITION_IN_PROGRESS'),
    message: z.string(),
  }),
});

export const PageTransitionIncompleteErrorSchema = z.object({
  error: z.object({
    code: z.literal('PAGE_TRANSITION_INCOMPLETE'),
    message: z.string(),
  }),
});

export type PageNotFoundError = z.infer<typeof PageNotFoundErrorSchema>;
export type PageNotGrantedError = z.infer<typeof PageNotGrantedErrorSchema>;
export type PageSectionNotFoundError = z.infer<typeof PageSectionNotFoundErrorSchema>;
export type PageContentTypeUnsupportedError = z.infer<typeof PageContentTypeUnsupportedErrorSchema>;
export type PageLinkShareUnavailableError = z.infer<typeof PageLinkShareUnavailableErrorSchema>;
export type PageWriteRefusalDetails = Readonly<z.infer<typeof PageWriteRefusalDetailsSchema>>;
export type PageWriteNotGrantedError = z.infer<typeof PageWriteNotGrantedErrorSchema>;
export type PageRevisionError = z.infer<typeof PageRevisionErrorSchema>;
export type PageLiveEditConflictError = z.infer<typeof PageLiveEditConflictErrorSchema>;
export type PageLiveWriteNotSavedError = z.infer<typeof PageLiveWriteNotSavedErrorSchema>;
export type IdempotencyKeyRequiredError = z.infer<typeof IdempotencyKeyRequiredErrorSchema>;
export type IdempotencyKeyConflictError = z.infer<typeof IdempotencyKeyConflictErrorSchema>;
export type PageTransitionInProgressError = z.infer<typeof PageTransitionInProgressErrorSchema>;
export type PageTransitionIncompleteError = z.infer<typeof PageTransitionIncompleteErrorSchema>;

export const SeenPageRequestSchema = z.object({
  page_id: z.string(),
});
export type SeenPageRequest = z.infer<typeof SeenPageRequestSchema>;

export const SeenUsersResponseSchema = z.object({
  seenUsers: z.array(UserPublicSchema),
  seenUsersCount: z.number(),
});
export type SeenUsersResponse = z.infer<typeof SeenUsersResponseSchema>;

export const GetSeenUsersRequestSchema = z.object({
  page_id: z.string(),
  // Optional cap on returned `seenUsers`. `seenUsersCount` always reflects
  // the full count regardless of `limit`. Omit for the full list.
  limit: z.coerce.number().int().positive().optional(),
});
export type GetSeenUsersRequest = z.infer<typeof GetSeenUsersRequestSchema>;

// Watch (notification subscription) schemas
export const GetWatchStatusRequestSchema = z.object({
  page_id: z.string(),
});
export type GetWatchStatusRequest = z.infer<typeof GetWatchStatusRequestSchema>;

export const WatchStatusResponseSchema = z.object({
  watching: z.boolean(),
});
export type WatchStatusResponse = z.infer<typeof WatchStatusResponseSchema>;

export const SetWatchStatusRequestSchema = z.object({
  page_id: z.string(),
  watching: z.boolean(),
});
export type SetWatchStatusRequest = z.infer<typeof SetWatchStatusRequestSchema>;

// ---------------------------------------------------------------------------------------------
// RFC-0026 hierarchy creation (C-4): a creation is accepted, then published; the two can be separate requests.
// ---------------------------------------------------------------------------------------------

/** 202: the creation was accepted and did not publish in this request. Resume or cancel it by `pageId`. Not a success. */
export const PageCreationPendingResponseSchema = z
  .object({
    outcome: z.literal('pending'),
    pageId: z.string(),
  })
  .openapi('PageCreationPending');
export type PageCreationPendingResponse = z.infer<typeof PageCreationPendingResponseSchema>;

/**
 * 200 / 201: the creation published. Only the id: a caller that needs the Page reads it through the ordinary
 * authorized GET, which may refuse when the Page is no longer readable to it.
 */
export const PageCreationReceiptResponseSchema = z
  .object({
    outcome: z.literal('created'),
    pageId: z.string(),
  })
  .openapi('PageCreationReceipt');
export type PageCreationReceiptResponse = z.infer<typeof PageCreationReceiptResponseSchema>;

export const PageCreationCancelledResponseSchema = z
  .object({
    outcome: z.literal('cancelled'),
    pageId: z.string(),
  })
  .openapi('PageCreationCancelled');
export type PageCreationCancelledResponse = z.infer<typeof PageCreationCancelledResponseSchema>;

/**
 * 409 of a creation that cannot publish as requested: the parent scope it was accepted under changed
 * (`CREATION_SCOPE_CHANGED`), it was cancelled (`CREATION_CANCELLED`), its requested path is taken
 * (`PATH_CONFLICT`), or — for a cancel — it already published or its publication cannot be ruled out
 * (`CREATION_NOT_CANCELLABLE`). The Page id lets its author resume or cancel; nothing about the scope is returned.
 */
/**
 * A legacy page access change refused because the authority cutover froze them: a visibility change or a link claim
 * while frozen, a visibility change after the cutover, and a creation that would set a private legacy ACL (any creation
 * while frozen). A fixed code and message; clients branch on the code.
 */
export const AuthorizationFrozenErrorSchema = z
  .object({
    error: z.object({
      code: z.literal('AUTHORIZATION_FROZEN'),
      message: z.literal('Authorization changes are frozen'),
    }),
  })
  .openapi('AuthorizationFrozenError');
export type AuthorizationFrozenError = z.infer<typeof AuthorizationFrozenErrorSchema>;

export const PageCreationConflictErrorSchema = z
  .object({
    error: z.object({
      code: z.enum(['CREATION_SCOPE_CHANGED', 'CREATION_CANCELLED', 'PATH_CONFLICT', 'CREATION_NOT_CANCELLABLE', 'AUTHORIZATION_FROZEN']),
      message: z.string(),
      details: z.object({ pageId: z.string() }).optional(),
    }),
  })
  .openapi('PageCreationConflictError');
export type PageCreationConflictError = z.infer<typeof PageCreationConflictErrorSchema>;

export const PageCreationIdParamSchema = z.object({
  pageId: z
    .string()
    .regex(/^[0-9a-f]{24}$/)
    .openapi({ param: { name: 'pageId', in: 'path' }, example: '66a1f2c3d4e5f60718293a4b' }),
});

/**
 * RFC-0011 §8 — page tool catalog (read 7 + write 6).
 *
 * Each tool is a data-driven `ToolDescriptor`: its `schema` reuses the
 * `@crowi/api-contract` Zod schema's `.shape` for boundary validation
 * (RFC-0011 §6), `method` + `path` name the in-process route it
 * dispatches to (bare path, no `/api`), and `resultMapper` turns the
 * route's JSON envelope into an MCP tool result (RFC-0011 §9).
 *
 * Schema notes (architecturalNotes "ズレ表"):
 *  - `crowi_get_page_history` dispatches to `/pages/{page_id}/revisions`.
 *    `ListRevisionsRequestSchema` only carries `{ limit, offset }`, so we
 *    compose a `page_id` field into the tool schema; the server splices
 *    it into the path and the rest becomes the query.
 *  - `crowi_get_revision` dispatches to `/pages/revisions/{id}`. The
 *    route has no named request schema (only the `id` path param), so the
 *    tool defines a thin `{ id }` shape locally.
 *  - `crowi_delete_page` / `crowi_revert_page` reuse the body schemas that
 *    `contracts/page.ts` keeps local (not exported from `schemas/`). To
 *    avoid widening the contract surface (which would force an
 *    api-contract rebuild + OpenAPI regen), the MCP layer defines the same
 *    shapes here rather than exporting them — they are a thin, stable
 *    `{ page_id, … }`.
 *  - `crowi_update_page`: `UpdatePageRequestSchema.revision_id` is
 *    optional in the contract; the optimistic-lock 409 is enforced by the
 *    handler. The tool description strongly requires it (fetch → update),
 *    but the schema is left as-is (not forced required) so the contract is
 *    the single source of truth and a model that omits it gets the
 *    handler's 409 rather than a divergent MCP-only validation error.
 */
import {
  AutocompleteRequestSchema,
  CreatePageRequestSchema,
  GetBacklinksRequestSchema,
  formatTocLine,
  GetPageRequestSchema,
  GetPageSectionRequestSchema,
  ListPageChildrenRequestSchema,
  ListPagesRequestSchema,
  ListRevisionsRequestSchema,
  RenamePageRequestSchema,
  tocLabel,
  UpdatePageRequestSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import { ApiToolError } from '../dispatch';
import { errorResult, generateNonce, type McpToolResult, okResult, okResultWithBody, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';
import { PLAN_TOOL_SENTENCE } from './access-plans';
import { ARTIFACT_HTML_RULES_NOTE } from './artifact-note';
import { GUIDELINES_DESCRIPTION_NOTE } from './guidelines';

// --- local shapes for routes without an exported named request schema ---

/** `crowi_get_page_history` — `page_id` (path) + list query. */
const GetPageHistoryShape = {
  page_id: z.string().describe('The page id whose revision history to list.'),
  ...ListRevisionsRequestSchema.shape,
};

/** `crowi_get_revision` — single revision by id (the route's `{id}` param). */
const GetRevisionShape = {
  id: z.string().describe('The revision id to fetch (the `revision._id`).'),
};

/**
 * RFC-0026 E-5 — what every path-operation tool also takes: a dry-run `preview`, the confirmations a model-authority
 * execute needs (named like the HTTP fields), and an optional `idempotencyKey` (one is made up when omitted and
 * returned with a pending answer, so the same call can be sent again).
 */
const HierarchyToolFields = {
  preview: z
    .boolean()
    .optional()
    .describe(
      'When true, only preview the operation (nothing is changed): returns what it would do, and under page-level permissions the previewToken and confirmations to execute it.',
    ),
  previewToken: z.string().optional().describe('The previewToken a preview returned. Required to execute when the preview returned one.'),
  scopeConfirmationDigest: z.string().optional().describe("The preview's `confirmation.scopeEffect.digest`, confirming the permission change it reported."),
  confirmDestructive: z
    .boolean()
    .optional()
    .describe("Set with `confirmationDigest` / `confirmationReason` when the preview's `confirmation.destructive` asks for it."),
  confirmationDigest: z.string().optional(),
  confirmationReason: z.enum(['no-actionable-manager', 'predecessor-unreadable', 'root-everyone-lowered']).optional(),
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,128}$/)
    .optional()
    .describe(
      'Idempotency-Key for this request. Send the same key with the same arguments to continue a pending operation. A new one is made up when omitted.',
    ),
};

/** `crowi_delete_page` — same shape as `contracts/page.ts` DeletePageRequestSchema. */
const DeletePageShape = {
  page_id: z.string().describe('The page id to delete.'),
  revision_id: z
    .string()
    .optional()
    .describe('Latest known revision id for optimistic-lock; recommended to avoid deleting a page edited since you last read it.'),
  completely: z.boolean().optional().describe('When true, hard-delete (skip trash). Defaults to a soft delete into /trash.'),
  ...HierarchyToolFields,
};

/** `crowi_revert_page` — restore a soft-deleted page from trash. */
const RevertPageShape = {
  page_id: z.string().describe('The id of the soft-deleted (trash) page to restore.'),
  ...HierarchyToolFields,
};

/**
 * `crowi_revert_to_revision` — revert a page's body to a past revision.
 * Same `{ page_id, revision_id }` shape as `contracts/page.ts`
 * RevertToRevisionRequestSchema; defined locally to avoid widening the
 * contract surface (matching RevertPageShape / DeletePageShape).
 */
const RevertToRevisionShape = {
  page_id: z.string().describe('The id of the page to revert.'),
  revision_id: z.string().describe('The id of the PAST revision whose body to revert TO (from `crowi_get_page_history`).'),
};

/**
 * RFC-0020 §T-1 — the write-only content-type declaration `crowi_create_page`
 * / `crowi_update_page` accept. Omitted (not inferred from `body`) means the
 * server default: markdown on create, the page's current kind on update.
 */
const ARTIFACT_DESCRIPTION_NOTE = `When content_type is 'artifact', supply one self-contained HTML document: ${ARTIFACT_HTML_RULES_NOTE} Keep the selected tab or screen in location.hash and restore it on load, so that a reader stays there when the page is updated.`;
const ContentTypeField = z
  .enum(['markdown', 'artifact'])
  .optional()
  .describe(
    "The page kind to declare for this write. Omit to keep the server default (markdown on create, the page's current kind on update). Never inferred from `body`.",
  );

/**
 * RFC-0020 §M-2/M-4 — `requestFrom` for `crowi_create_page` /
 * `crowi_update_page`: when the validated input carries `content_type`,
 * declare it via the `X-Crowi-Page-Content-Type` header (the write-path
 * leaf's discriminator) and remove it from the JSON body so it is not sent
 * twice. Omitted input → `undefined` → no header, no body change.
 */
const requestFromContentType: NonNullable<ToolDescriptor['requestFrom']> = (args) => {
  const contentType = args.content_type;
  if (contentType !== 'markdown' && contentType !== 'artifact') return undefined;
  return { headers: { 'X-Crowi-Page-Content-Type': contentType }, omitFromBody: ['content_type'] };
};

/**
 * RFC-0026 C-4a — `crowi_create_page`'s two id-only variants: `resumePageId` finishes a creation this caller accepted
 * earlier, `cancelCreationPageId` cancels one. Each takes the page id alone and is exclusive with a new create's
 * fields: a resume never resends a body and a cancel never carries one.
 */
const CreationIdField = z.string().regex(/^[0-9a-f]{24}$/);
const NEW_CREATE_FIELDS = ['path', 'body', 'grant', 'content_type'] as const;

const creationVariantError = (message: string) => new ApiToolError(400, { error: { code: 'VALIDATION_ERROR', message } });

const routeCreateVariant: NonNullable<ToolDescriptor['routeFrom']> = (args) => {
  const resume = args.resumePageId;
  const cancel = args.cancelCreationPageId;
  if (resume === undefined && cancel === undefined) {
    if (typeof args.path !== 'string' || typeof args.body !== 'string') throw creationVariantError('A new page needs `path` and `body`.');
    return undefined;
  }
  if (resume !== undefined && cancel !== undefined) throw creationVariantError('`resumePageId` and `cancelCreationPageId` cannot be combined.');
  if (NEW_CREATE_FIELDS.some((field) => args[field] !== undefined)) {
    throw creationVariantError('`resumePageId` / `cancelCreationPageId` take the page id only: no `path`, `body`, `grant` or `content_type`.');
  }
  return resume !== undefined
    ? { method: 'POST', path: '/pages/{resumePageId}/creation/resume' }
    : { method: 'DELETE', path: '/pages/{cancelCreationPageId}/creation' };
};

/** E-5: the key (and no other dry-run field) leaves the body as the `Idempotency-Key` header. */
export const requestFromIdempotencyKey: NonNullable<ToolDescriptor['requestFrom']> = (args) => {
  const headers: Record<string, string> = {};
  if (typeof args.idempotencyKey === 'string') headers['Idempotency-Key'] = args.idempotencyKey;
  return { headers, omitFromBody: ['idempotencyKey', 'preview'] };
};

/** E-5: `preview: true` sends the move to its preview with the preview's own fields; an execute keeps its route. */
const routeMovePreview: NonNullable<ToolDescriptor['routeFrom']> = (args) =>
  args.preview === true
    ? { method: 'POST', path: '/pages/move-preview', body: ['page_id', 'new_path', 'include_descendants', 'create_redirect', 'strategy'] }
    : undefined;

const routeDeletePreview: NonNullable<ToolDescriptor['routeFrom']> = (args) => {
  if (args.preview !== true) return undefined;
  // A hard delete has no preview: it is executed, or refused, as it always was.
  if (args.completely === true)
    throw new ApiToolError(400, { error: { code: 'VALIDATION_ERROR', message: '`preview` previews a move to the trash; a hard delete has no preview.' } });
  return { method: 'POST', path: '/pages/trash-preview', body: ['page_id'] };
};

const routeRevertPreview: NonNullable<ToolDescriptor['routeFrom']> = (args) =>
  args.preview === true ? { method: 'POST', path: '/pages/restore-preview', body: ['page_id'] } : undefined;

// --- result mappers (RFC-0011 §9) ----------------------------------------

/**
 * A path operation's answer: a preview as it came, an accepted operation that did not finish (not a success — it says
 * how to continue), or the page as every other write returns it.
 */
const mapHierarchyResult = (body: unknown, args: Record<string, unknown>) => {
  const record = (body ?? {}) as Json;
  if (args.preview === true) return okResult(JSON.stringify(record, null, 2), { preview: record });
  if (record.outcome === 'pending' && typeof record.operationId === 'string') {
    const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '';
    return okResult(
      `The operation was accepted but has not finished (operation ${record.operationId}). Call this tool again with the same arguments and idempotencyKey "${key}" to continue, or ask an administrator to run the repair.`,
      { outcome: 'pending', operation_id: record.operationId, idempotency_key: key },
    );
  }
  if (record.page === undefined && typeof record.renamed_count === 'number')
    return okResult(`Moved ${record.renamed_count} pages.`, { renamed_count: record.renamed_count });
  return mapPageResult(body);
};

type Json = Record<string, unknown>;

/** Shown in place of a save date that is a substitute, not the real one. */
const DATE_UNKNOWN_LABEL = 'Date unknown';

/** Says so in a text block of its own, leaving the fenced body block as it is. */
const withDateUnknown = (result: McpToolResult, revision: Json): McpToolResult =>
  revision.dateKnown === false ? { ...result, content: [...result.content, { type: 'text', text: DATE_UNKNOWN_LABEL }] } : result;

/**
 * Pull the revision body + structured meta from a `{ page }` envelope. The
 * body is the primary payload, so it is carried in both `content[0].text`
 * and `structuredContent.body` (RFC-0011 §9, `okResultWithBody`) — clients
 * that prefer `structuredContent` would otherwise lose it.
 */
/**
 * `crowi_create_page`'s result: a published page as usual (`outcome: 'created'`), an id-only created receipt, a
 * cancelled creation, or a pending one — which is not a success and says how to finish it.
 */
const mapCreateResult = (body: unknown) => {
  const outcome = (body as { outcome?: unknown }).outcome;
  const pageId = (body as { pageId?: unknown }).pageId;
  if (outcome === 'pending' && typeof pageId === 'string') {
    return okResult(
      `The page creation was accepted but is not published yet (page id ${pageId}). Call crowi_create_page with { resumePageId: "${pageId}" } to finish it, or { cancelCreationPageId: "${pageId}" } to cancel it.`,
      { outcome: 'pending', page_id: pageId },
    );
  }
  if (outcome === 'created' && typeof pageId === 'string') return okResult(`Created (page id ${pageId}).`, { outcome: 'created', page_id: pageId });
  if (outcome === 'cancelled' && typeof pageId === 'string')
    return okResult(`Cancelled the page creation ${pageId}.`, { outcome: 'cancelled', page_id: pageId });
  const mapped = mapPageResult(body);
  return { ...mapped, structuredContent: { ...(mapped.structuredContent ?? {}), outcome: 'created' } };
};

const mapPageResult = (body: unknown) => {
  const page = (body as { page?: Json }).page ?? {};
  const revision = (page.revision as Json | undefined) ?? {};
  const text = typeof revision.body === 'string' ? revision.body : JSON.stringify(page, null, 2);
  // RFC-0020 §R-1 — the selected Revision's own `contentType` is
  // authoritative (it is what a `revision_id`-scoped read actually returned);
  // `page.contentType` is only a same-write denormalized hint, read here as a
  // fallback for the delete/revert/rename resultMappers, whose dispatched
  // routes return a page with no populated `revision` at all.
  const contentType = typeof revision.contentType === 'string' ? revision.contentType : page.contentType;
  return withDateUnknown(
    okResultWithBody(text, {
      path: page.path,
      page_id: page._id,
      revision_id: revision._id,
      grant: page.grant,
      updatedAt: page.updatedAt,
      content_type: contentType,
      // The read states the caller's access (null when unknown); a write's page carries none, so it stays absent.
      ...(page.access !== undefined ? { access: page.access } : {}),
      ...(revision.dateKnown === false ? { dateKnown: false, createdAt: revision.createdAt } : {}),
    }),
    revision,
  );
};

/**
 * `crowi_get_toc` — the selected revision's headings from the same `GET /pages` answer. An artifact revision has no
 * markdown headings, so it is refused here (the route itself answers 200 for it).
 */
const mapTocResult = (body: unknown) => {
  const page = (body as { page?: Json }).page ?? {};
  const revision = (page.revision as Json | undefined) ?? {};
  const contentType = typeof revision.contentType === 'string' ? revision.contentType : (page.contentType ?? 'markdown');
  if (contentType !== 'markdown') {
    return errorResult(
      new ApiToolError(422, { error: { code: 'PAGE_CONTENT_TYPE_UNSUPPORTED', message: 'Sections are not available for artifact (HTML) pages' } }),
    );
  }
  const meta = (revision.meta as Json | undefined) ?? {};
  const entries = ((meta.toc as Array<{ level: number; text: string; anchorId: string }> | undefined) ?? []).filter(
    (entry) => entry && typeof entry.anchorId === 'string',
  );
  return okResultWithBody(entries.length ? entries.map(formatTocLine).join('\n') : 'No headings.', {
    path: page.path,
    page_id: page._id,
    revision_id: revision._id,
    content_type: contentType,
    toc: entries.map((entry) => ({ level: entry.level, text: tocLabel(entry.text), anchor_id: entry.anchorId })),
  });
};

/** `crowi_get_section` — one section's markdown from `GET /pages/section`. */
const mapSectionResult = (body: unknown) => {
  const section = (body as { section?: Json }).section ?? {};
  return okResultWithBody(typeof section.body === 'string' ? section.body : '', {
    path: section.path,
    page_id: section.pageId,
    revision_id: section.revisionId,
    anchor_id: section.anchorId,
    level: section.level,
    text: typeof section.text === 'string' ? tocLabel(section.text) : section.text,
  });
};

/** `{ revision }` single revision body (carried in both places, see above). */
const mapRevisionResult = (body: unknown) => {
  const revision = (body as { revision?: Json }).revision ?? {};
  const text = typeof revision.body === 'string' ? revision.body : JSON.stringify(revision, null, 2);
  // RFC-0020 §R-1b — this IS the revision (no page-level hint to fall back
  // to), so its own `contentType` is the whole answer.
  return withDateUnknown(
    okResultWithBody(text, {
      revision_id: revision._id,
      path: revision.path,
      createdAt: revision.createdAt,
      content_type: revision.contentType,
      ...(revision.dateKnown === false ? { dateKnown: false } : {}),
    }),
    revision,
  );
};

/**
 * The listing's portal / content page reduced to which page it is and the caller's access to it. The HTTP response
 * carries its full detail (revision body, rendered AST, ...); none of that is passed on, so a listing never becomes a
 * second, unwrapped channel for page content.
 */
const pageIdentityWithAccess = (value: unknown): Json | null => {
  if (value === null || typeof value !== 'object') return null;
  const page = value as Json;
  return { _id: page._id, path: page.path, access: page.access ?? null };
};

/**
 * Build a list result mapper: extract `field` from the envelope, render a
 * compact `count noun(s):` text summary (one `formatLine` per item, or
 * `empty` when none), and echo the full array plus any `extra` structured
 * fields. All the `{ pages } / { children } / { revisions } / …` listings
 * share this shape (RFC-0011 §9), so each is one config row, not a copy.
 */
const listMapper =
  (opts: { field: string; noun: string; empty: string; formatLine: (item: Json) => string; extra?: (env: Json) => Json }) => (body: unknown) => {
    const env = (body as Json) ?? {};
    const items = (env[opts.field] as Array<Json> | undefined) ?? [];
    const lines = items.map(opts.formatLine);
    const text = items.length ? `${items.length} ${opts.noun}(s):\n${lines.join('\n')}` : opts.empty;
    return okResult(text, { [opts.field]: items, ...(opts.extra?.(env) ?? {}) });
  };

/**
 * `{ pages }` listings. The paths are user-chosen text, so the whole list sits inside one untrusted fence in
 * `content[0].text`, and the raw rows in `structuredContent` are flagged `trust: 'untrusted'`.
 */
const mapPageListResult = (body: unknown) => {
  const env = (body ?? {}) as Json;
  const pages = (env.pages as Array<Json> | undefined) ?? [];
  const lines = pages.map((p) => `- ${String(p.path)}`).join('\n');
  const text = pages.length ? `${pages.length} page(s):\n${wrapUntrusted(lines, generateNonce())}` : 'No pages found.';
  return okResult(text, {
    pages,
    trust: 'untrusted',
    total: env.total,
    pager: env.pager,
    ...(env.appliedPathPrefix !== undefined ? { appliedPathPrefix: env.appliedPathPrefix } : {}),
    ...(env.portalPage !== undefined ? { portalPage: pageIdentityWithAccess(env.portalPage) } : {}),
    ...(env.contentPage !== undefined ? { contentPage: pageIdentityWithAccess(env.contentPage) } : {}),
  });
};

/** `{ children }` segment list. */
const mapChildrenResult = listMapper({
  field: 'children',
  noun: 'child segment',
  empty: 'No child pages.',
  formatLine: (c) => `- ${String(c.path)}${c.isPage ? '' : ' (directory)'}`,
});

/** `{ revisions, pager }` history. */
const mapRevisionListResult = listMapper({
  field: 'revisions',
  noun: 'revision',
  empty: 'No revisions.',
  formatLine: (r) => `- ${String(r._id)} @ ${r.dateKnown === false ? DATE_UNKNOWN_LABEL : String(r.createdAt)}`,
  extra: (env) => ({ pager: env.pager }),
});

/** `{ backlinks, hasNext }`. */
const mapBacklinksResult = listMapper({
  field: 'backlinks',
  noun: 'backlink',
  empty: 'No backlinks.',
  formatLine: (b) => `- ${String((b.fromPage as Json | undefined)?.path ?? b._id)}`,
  extra: (env) => ({ hasNext: env.hasNext }),
});

/** `{ results }` autocomplete candidates. */
const mapAutocompleteResult = listMapper({
  field: 'results',
  noun: 'suggestion',
  empty: 'No suggestions.',
  formatLine: (r) => `- ${String(r.label)}`,
});

/** The id of the page a read returned, when it returned one. */
const idOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

// --- the table -----------------------------------------------------------

export const pageTools: ToolDescriptor[] = [
  // ---------------------------------------------------------------- reads
  {
    name: 'crowi_get_page',
    description:
      "Read a wiki page (body + metadata) by `path` or `page_id`. Returns the page body as text — markdown for an ordinary page, or the single self-contained HTML document for an artifact page (see `content_type` in the result). Read this before updating a page so you have its current `revision_id`. `access` states what this token may do on the page: `accountLevel` (the account's level), `effectiveLevel` (the level this token's scopes reach) and `operations` (readContent / addComment / editContent / revertRevision / writeAttachments / changePolicy). `access: null` means unknown, neither permission nor denial; an operation's real answer is the response to trying it.",
    method: 'GET',
    path: '/pages',
    schema: GetPageRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapPageResult,
    readsPageBody: (body) => idOf((body as { page?: Json } | null)?.page?._id),
  },
  {
    name: 'crowi_get_toc',
    description:
      'List the headings of a long markdown page (by `path` or `page_id`, optionally `revision_id`) without its body. Each heading is `anchor_id`, its depth and its text; `anchor_id` is what `crowi_get_section` takes. Use this first, then call `crowi_get_section` with the `anchor_id` of the part you need instead of reading the whole page with `crowi_get_page`. Not available for artifact (HTML) pages.',
    method: 'GET',
    path: '/pages',
    schema: GetPageRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapTocResult,
  },
  {
    name: 'crowi_get_section',
    description:
      'Read one section of a markdown page: the heading whose `anchor_id` `crowi_get_toc` returned, and everything under it up to the next heading of the same or a higher level (deeper sub-headings are included). Pass `path` or `page_id` as for `crowi_get_page`, plus `anchor`. Call `crowi_get_toc` first to learn the anchors. Not available for artifact (HTML) pages.',
    method: 'GET',
    path: '/pages/section',
    schema: GetPageSectionRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapSectionResult,
    readsPageBody: (body) => idOf((body as { section?: Json } | null)?.section?.pageId),
  },
  {
    name: 'crowi_list_pages',
    description:
      'List wiki pages under a `path` or created by a `user`, paginated. Returns page paths and metadata, not bodies. A `path` ending in `/` already lists the whole subtree, but lists its portal page separately (`portalPage` / `contentPage`, carrying only `_id`, `path` and `access`). For a flat list of every page whose path literally starts with a prefix (case-sensitive; `/team` also matches `/teamwork`, `/team/` only what is under it, the portal page included), pass `path_prefix` instead: it cannot be combined with `path` / `user` / `revision_id`, takes `limit` 1-100 and `offset`, and each row carries `backlinkCount`. The list is complete once `offset + pages.length >= total`. When paging, use `sort=path`: with the default `updatedAt`, pages updated at the same time have no defined order, so offset paging can repeat or skip them. Each `pages[].access` is what this token may do on that page (null: unknown).',
    method: 'GET',
    path: '/pages/list',
    schema: ListPagesRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapPageListResult,
  },
  {
    name: 'crowi_list_child_pages',
    description:
      'List the child segments under a portal `path` (sidebar/tree navigation). Use `/` to list the top-level segments. `depth` (1-2, default 1) widens the result to that many levels, returned as one flat list where each row carries its own full path. `pageAccess` / `portalAccess` are what this token may do on the page and on the portal saved at that row (null when there is none, or when unknown).',
    method: 'GET',
    path: '/pages/children',
    schema: ListPageChildrenRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapChildrenResult,
  },
  {
    name: 'crowi_get_page_history',
    description: "List a page's revision history (newest first), metadata only. Pass `page_id`; use `crowi_get_revision` to fetch a specific revision's body.",
    method: 'GET',
    path: '/pages/{page_id}/revisions',
    schema: GetPageHistoryShape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapRevisionListResult,
  },
  {
    name: 'crowi_get_revision',
    description:
      "Fetch a single revision's full body by revision `id` — markdown or, for an artifact revision, the single self-contained HTML document (see `content_type` in the result).",
    method: 'GET',
    path: '/pages/revisions/{id}',
    schema: GetRevisionShape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapRevisionResult,
  },
  {
    name: 'crowi_get_backlinks',
    description: 'List pages that link to the given page (`page_id`), paginated.',
    method: 'GET',
    path: '/backlinks',
    schema: GetBacklinksRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapBacklinksResult,
  },
  {
    name: 'crowi_autocomplete_pages',
    description: 'Suggest page paths matching a partial query `q` (path completion). Use to discover exact page paths before reading.',
    method: 'GET',
    path: '/pages/autocomplete',
    schema: AutocompleteRequestSchema.shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapAutocompleteResult,
  },
  // --------------------------------------------------------------- writes
  {
    name: 'crowi_create_page',
    description: `Create a new wiki page at \`path\` with \`body\` (markdown by default; optional \`grant\` sets the new page's initial visibility: 1 public, 2 restricted, 3 specified, 4 owner). Fails if a page already exists at \`path\`. Paths are slash-separated hierarchies; date-based pages nest by slash, not hyphens — use \`/parent/YYYY/MM/DD/title\` (e.g. /crowi/qa/2026/06/08/mcp-server), not \`/parent/2026-06-08-title\`. ${GUIDELINES_DESCRIPTION_NOTE} The result's \`outcome\` is \`created\`, or \`pending\` when the server accepted the page but did not publish it yet: then call this tool again with only \`resumePageId\` (the returned page id) to finish it, or only \`cancelCreationPageId\` to cancel it — neither resends the body. ${ARTIFACT_DESCRIPTION_NOTE}`,
    method: 'POST',
    path: '/pages',
    // The whole strict object, not its shape: an unknown key (a stray `revision_id`, a typo) is refused by the SDK. The
    // new-create fields are optional only so the id-only variants can omit them; `routeFrom` requires them otherwise.
    schema: CreatePageRequestSchema.partial({ path: true, body: true })
      .extend({
        content_type: ContentTypeField,
        resumePageId: CreationIdField.optional().describe('Finish a creation this caller accepted earlier (a pending result). Pass it alone.'),
        cancelCreationPageId: CreationIdField.optional().describe('Cancel a creation this caller accepted that has not published. Pass it alone.'),
      })
      .strict(),
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapCreateResult,
    requestFrom: requestFromContentType,
    routeFrom: routeCreateVariant,
  },
  {
    name: 'crowi_update_page',
    description: `Update a page (\`page_id\`) with a new \`body\`. ALWAYS pass \`revision_id\` (the page's current revision, from \`crowi_get_page\`) for optimistic locking — a stale \`revision_id\` returns a 409 conflict and you must re-fetch the page and retry. The returned \`revision_id\` is the new one for chaining edits. If people are editing the page, your change appears in their editor without a reload and their unsaved typing is kept. The returned body is what was saved and may include that typing; base your next edit on it or on the body you sent — neither removes their input. A 409 \`PAGE_LIVE_EDIT_CONFLICT\` means your change overlaps unsaved typing and nothing was written. Reading the page again does not show that typing. When the error names lines of a revision, send the change again without touching those lines or inserting between them, or wait until the person editing saves; when it names none, read the page again with \`crowi_get_page\` and retry. A 503 \`PAGE_LIVE_WRITE_NOT_SAVED\` means the change reached the editor but was not saved: call again with the same arguments. Omitting \`content_type\` keeps the page's current kind. This changes the body only: \`grant\` and any other unknown argument are rejected. ${PLAN_TOOL_SENTENCE} ${ARTIFACT_DESCRIPTION_NOTE}`,
    method: 'PUT',
    path: '/pages',
    // The whole strict object: `grant`, like any other unknown key, is refused before anything is dispatched.
    schema: UpdatePageRequestSchema.extend({ content_type: ContentTypeField }).strict(),
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapPageResult,
    requestFrom: requestFromContentType,
  },
  {
    name: 'crowi_rename_page',
    description: `Rename/move a page (\`page_id\`) to \`new_path\`. ${GUIDELINES_DESCRIPTION_NOTE} Optionally pass \`revision_id\` (optimistic lock), \`create_redirect\` to leave a redirect at the old path (omitted means no redirect), and \`include_descendants\` to move the whole subtree. Pass \`preview: true\` first to see what the move would do; when it returns a \`previewToken\`, execute with that token, a \`strategy\` from its \`allowedStrategies\` when it lists any, and the confirmations it asks for. A pending answer is not a success: call again with the same arguments and idempotencyKey.`,
    method: 'POST',
    path: '/pages/rename',
    schema: { ...RenamePageRequestSchema.shape, ...HierarchyToolFields },
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapHierarchyResult,
    requestFrom: requestFromIdempotencyKey,
    routeFrom: routeMovePreview,
    idempotencyKey: 'optional',
  },
  {
    name: 'crowi_delete_page',
    description:
      'Delete a page (`page_id`). By default a soft delete into /trash (recoverable via `crowi_revert_page`); pass `preview: true` first to see what it would do, then execute with the `previewToken` and confirmations it returns. Pass `completely: true` to hard-delete (no preview). A pending answer is not a success: call again with the same arguments and idempotencyKey.',
    method: 'DELETE',
    path: '/pages',
    schema: DeletePageShape,
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapHierarchyResult,
    requestFrom: requestFromIdempotencyKey,
    routeFrom: routeDeletePreview,
    idempotencyKey: 'optional',
  },
  {
    name: 'crowi_revert_page',
    description:
      'Restore a soft-deleted (trash) page back to its original path by `page_id`. Pass `preview: true` first to see what it would do, then execute with the `previewToken` and confirmations it returns. A pending answer is not a success: call again with the same arguments and idempotencyKey.',
    method: 'POST',
    path: '/pages/revert',
    schema: RevertPageShape,
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapHierarchyResult,
    requestFrom: requestFromIdempotencyKey,
    routeFrom: routeRevertPreview,
    idempotencyKey: 'optional',
  },
  {
    name: 'crowi_revert_to_revision',
    description:
      'Revert a page (`page_id`) to one of its PAST revisions (`revision_id`, from `crowi_get_page_history`). Non-destructive: the old body is stacked as a new revision on top of the current latest, so the full history is preserved. Distinct from `crowi_revert_page`, which restores a soft-deleted page from the trash. Returns the page with the reverted body as its new latest revision. If restoring an artifact revision is rejected, retrieve that revision’s body with crowi_get_revision, fix the reported HTML issues, retrieve the current revision_id with crowi_get_page, and pass that current revision_id to crowi_update_page to save the corrected body.',
    method: 'POST',
    path: '/pages/revert-to-revision',
    schema: RevertToRevisionShape,
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapPageResult,
  },
];

/**
 * RFC-0011 §7 — per-request MCP server factory + data-driven tool table.
 *
 * `buildMcpServer(ctx)` builds a fresh `McpServer` per request (stateless
 * transport, RFC-0011 §4). The server registers the static tool catalog,
 * but every tool closes over the request's `dispatch` (which carries the
 * authenticated caller in a private dispatch context), so tool calls run with the caller's identity
 * and inherit the dispatched route's scope enforcement (RFC-0011 §5.2).
 *
 * The tool catalog is **data-driven**: each tool is a `ToolDescriptor`
 * row `{ name, method, path, ... }`, so adding a tool is one row, not a
 * new code path (RFC-0011 §8). Three request shapes are supported:
 *   - **query** tools (GET): the validated input becomes the query bag.
 *   - **body** tools (POST/PUT/PATCH/DELETE): the validated input becomes the
 *     JSON body.
 *   - **path-param** tools: one or more input fields are spliced into the
 *     route path (e.g. `/pages/{page_id}/revisions`) and the remainder
 *     becomes the query / body.
 */
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodObject, ZodRawShape } from 'zod';

import { formatWikiGuidelinesBlock } from 'src/util/wiki-guidelines';

import { ApiToolError, type Dispatch, type DispatchInit } from './dispatch';
import { type McpToolResult, okResult, reduceEmbeddedUsers, runTool } from './result';
import { accessTools } from './tools/access';
import { accessPlanTools, PLAN_TOOL_SENTENCE } from './tools/access-plans';
import { accessRestoreTools } from './tools/access-restore';
import { attachmentTools } from './tools/attachment';
import { batchMoveTools } from './tools/batch-move';
import { feedTools } from './tools/feed';
import { pageTools } from './tools/page';
import { guidelinesTools } from './tools/guidelines';
import { searchTools } from './tools/search';

/** Server identity advertised to MCP clients (`initialize` response). */
const SERVER_INFO = {
  name: 'crowi',
  version: '1.0.0',
} as const;

const EMBED_AVAILABLE = `- To place a small HTML component inside a page's prose, pass the HTML to
  crowi_embed_html and write the returned \`markdown\` into the page body as
  its own paragraph. For an HTML file already on disk, upload it with
  crowi_begin_attachment_upload and \`artifact: true\` instead. The tool
  descriptions give the HTML rules and the size limit.`;

const EMBED_NOT_AVAILABLE = `- This connection cannot add files, so it cannot add a new HTML component to a
  page's prose. If the user asks for one, tell them to connect again and allow
  read and write, or to use a personal access token with \`attachments:write\`.`;

/**
 * Server-level usage guidance returned in the `initialize` response. MCP
 * clients surface this to the model as a system-prompt-style hint (MCP
 * spec: `instructions`), so it is the place for cross-cutting Crowi
 * conventions that no single tool owns — path shape, date-page nesting,
 * the get-before-update lock dance, and grant values.
 */
const serverInstructions = (canUploadFiles: boolean): string => `This server exposes a Crowi wiki (team knowledge base). When the user asks to
search/read/create/update wiki pages, use these crowi_* tools — they operate on
the wiki, not the local filesystem or codebase.

Path conventions:
- Paths are slash-separated hierarchies. \`/x\` (no trailing slash) is an
  ordinary page, shown as its body. \`/x/\` (trailing slash) is the place of
  a portal: it is shown together with the list of the pages under it. The list
  is there even when nobody has written a page at \`/x/\`; creating one adds its
  body above the list.
- While one of \`/x\` and \`/x/\` exists, the other cannot be created. To make an
  existing \`/x\` the portal of its sub-pages, rename it to \`/x/\` with
  crowi_rename_page (\`preview: true\` first, as for any move).
- Date-based pages nest by slash, NOT hyphens: \`/parent/YYYY/MM/DD/title\`
  (e.g. /crowi/qa/2026/06/08/mcp-server), never \`/parent/2026-06-08-title\`.

Linking to a page:
- The stable link is the ID form, \`<wiki origin>/<page id>\` — the \`_id\`
  crowi_get_page returns. It needs no encoding, survives renames, and is what
  Crowi's own share button copies. Prefer it whenever you hand a link to a
  person. However, links inside artifact HTML must use page paths such as
  /team/guide or ./guide; ID forms, including <wiki origin>/<page id> and
  /<page id>, cannot be used.
- In a path URL, a space in a page path is written \`+\` (\`/notes/my page\` →
  \`/notes/my+page\`). \`%20\` reads the same way, and a literal \`+\` cannot
  occur in a path.
- Do not percent-encode a URL that is already a URL. Encoding an encoded one
  turns \`%20\` into \`%2520\`, which addresses a page name nobody saved.

Editing:
- Before crowi_update_page, call crowi_get_page to read the current revision_id
  (optimistic lock). A stale revision_id returns a 409 conflict — refetch and retry.
- Before writing, call crowi_whoami and crowi_get_my_access to check your current credentials and access, then read the target page for its current permissions and revision.
- crowi_update_page changes the body only. It accepts no \`grant\`, and any
  argument it does not know is rejected rather than ignored.

Embedded HTML:
${canUploadFiles ? EMBED_AVAILABLE : EMBED_NOT_AVAILABLE}
- When the whole page is HTML, create it with \`content_type: 'artifact'\` instead.

Visibility (\`grant\` on create): 1 = public, 2 = restricted, 3 = specified users,
4 = owner only. Omit to default to public. The grant is the new page's initial
visibility, set when it is created. ${PLAN_TOOL_SENTENCE}

Feeds (saved page conditions, evaluated under the reader's own access):
- Work describe → preview → create: crowi_describe_feed_schema, then
  crowi_preview_feed (saves nothing), then crowi_create_feed.
- \`viewer: true\` resolves to whoever reads the feed, so one feed shows each
  reader different pages.
- A \`text\` condition (one keyword, in \`match\` only) works only if the
  server's search driver supports it; crowi_describe_feed_schema answers that.
  Results stay newest first, and a search engine may show a saved or renamed
  page only after its index lag.
- A response may hold few or no items and still carry \`nextCursor\`; follow
  it. A 503 means the pages could not be read, not that none matched.
- \`createdAt\` is when the page draft was first opened, not when it was
  published.
- To poll, keep the \`newestCursor\` of the first page, follow \`nextCursor\`
  with the same \`since\` until it is absent, then use the kept value as the
  next \`since\`.
- crowi_read_feed takes \`unread\`, \`body\` and \`changes\`; reading marks nothing
  read, crowi_mark_feed_read does, when the user asks or agrees.
- \`degraded\` lists clauses that could not be evaluated, so the result may not
  match the whole definition.
- \`author\` conditions can name roles: crowi_describe_feed_schema says whether
  they are available and which roles you can select (by default only your own).
- Role membership is read on every evaluation: a change applies from the next
  read from the start, and \`since\` does not backfill it.
- In a shared feed, role names are shown only to readers who can select them,
  but readers may infer role membership from the authors of matching pages.`;

/** How a tool's validated input is turned into a dispatch request. */
export type ToolKind = 'query' | 'body';

type ResultMapper = (body: unknown, args: Record<string, unknown>) => McpToolResult;
type ResultComposer = (body: unknown, args: Record<string, unknown>, dispatch: Dispatch) => Promise<McpToolResult>;

/**
 * How a tool turns the route's JSON answer into its result; both forms are handed the input the call was made with.
 * `compose` is for a tool that adds what other routes answer, and is used instead of `resultMapper`.
 */
type ResultShaping = { resultMapper: ResultMapper; compose?: undefined } | { resultMapper?: ResultMapper; compose: ResultComposer };

/**
 * A single tool definition. The dispatched route is `method path` (bare,
 * no `/api`); the route enforces scope, so the `scope` field here is
 * documentation only (it is never re-checked in the MCP layer).
 */
export type ToolDescriptor = ToolDescriptorFields & ResultShaping;

interface ToolDescriptorFields {
  /** MCP tool name, `crowi_<verb>_<noun>`. */
  name: string;
  /** Human + model-facing description. Documents revision_id etc. */
  description: string;
  /** HTTP method of the dispatched route. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  /**
   * Route path with optional `{param}` placeholders filled from the
   * input (e.g. `/pages/{page_id}/revisions`). Placeholder fields are
   * removed from the query / body after substitution.
   */
  path: string;
  /**
   * Input schema passed to `registerTool` for boundary validation: a raw shape, or a whole object schema when
   * the tool must refuse unknown keys. A `.strict()` object is handed to the SDK as is, so the SDK parses the
   * original `tools/call` arguments against it; a shape would let the SDK drop unknown keys before the tool sees them.
   */
  schema: ZodRawShape | ZodObject;
  /**
   * Whether the non-path input becomes the query string (GET) or the
   * JSON body (POST/PUT/PATCH/DELETE).
   */
  kind: ToolKind;
  /** Scope the dispatched route requires (documentation only). */
  scope: string;
  /**
   * Resolves the input with read-only dispatches before the route is picked. What it returns is the input of
   * `routeFrom`, `requestFrom`, the dispatch and the result shaping; `errorMapper` gets the input as it was sent.
   */
  resolveInput?: (args: Record<string, unknown>, dispatch: Dispatch) => Promise<Record<string, unknown>>;
  /**
   * Set only by a tool whose answer is the caller's own profile. Every other tool's response has its embedded user
   * rows reduced to their identity (`reduceEmbeddedUsers`) before the result shaping sees it.
   */
  returnsOwnProfile?: true;
  /** Shapes a non-2xx result; handed the validated input (idempotencyKey included) so a failure can still return the caller's key. */
  errorMapper?: (err: ApiToolError, args: Record<string, unknown>) => McpToolResult;
  /**
   * RFC-0026 E-5 — a tool whose route takes an `Idempotency-Key`: an input `idempotencyKey` is sent as that header,
   * and when the caller gave none one is made up here before anything else reads the input, so `requestFrom` sends
   * it and `resultMapper` can tell the caller which key to resend with.
   */
  idempotencyKey?: 'optional';
  /**
   * Answer an unexpected throw (dispatch or result shaping) as a fixed 500 `ApiToolError` handed to `errorMapper`, for
   * a tool whose failure result must still carry data. The thrown message is not passed on.
   */
  mapUnexpectedError?: true;
  /**
   * RFC-0020 §M-2 — derive dispatch headers from the tool's validated input.
   * Returns `undefined` when the input carries nothing header-worthy (the
   * common case): no header is sent and nothing is removed from the body.
   * When it returns a value, `omitFromBody` names the input keys that were
   * consumed into `headers`, or that the tool uses itself, and must not ride
   * along in the JSON body / query — a header name never maps mechanically to
   * a body field name, so the tool itself (not `server.ts`) is the one place
   * that knows the correspondence.
   */
  requestFrom?: (args: Record<string, unknown>) => Readonly<{ headers: Record<string, string>; omitFromBody: readonly string[] }> | undefined;
  /**
   * A tool with request variants (a create that may instead resume or cancel an accepted creation by id, a move that
   * may instead be previewed) picks the route from its validated input. `undefined` keeps `method` / `path`; a
   * variant's `path` may carry `{param}` placeholders, filled from the input like `path`. A variant sends no body
   * unless it names the input fields its body carries (`body`) or gives the body itself (`json`, which wins). A
   * variant that the input does not form throws an `ApiToolError`.
   */
  routeFrom?: (
    args: Record<string, unknown>,
  ) => Readonly<{ method: ToolDescriptorFields['method']; path: string; body?: readonly string[]; json?: unknown }> | undefined;
  /** A tool that reads a page's body names the page it read from the route's answer, so its editor can be told. */
  readsPageBody?: (body: unknown) => string | null;
}

/** Names of `{param}` placeholders in a path template. */
const pathParamNames = (path: string): string[] => [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);

/**
 * Substitute `{param}` placeholders in `path` from `input`, returning the
 * concrete path plus the remaining (non-path) input fields.
 */
const splicePathParams = (path: string, input: Record<string, unknown>): { path: string; rest: Record<string, unknown> } => {
  const names = pathParamNames(path);
  if (names.length === 0) return { path, rest: input };

  let concrete = path;
  const rest = { ...input };
  for (const name of names) {
    const value = rest[name];
    concrete = concrete.replace(`{${name}}`, encodeURIComponent(String(value ?? '')));
    delete rest[name];
  }
  return { path: concrete, rest };
};

/** The notice of a read is a side matter: nothing in it may change the tool's result. */
const notifyPageRead = (readsPageBody: (body: unknown) => string | null, onPageRead: (pageId: string) => void, body: unknown): void => {
  try {
    const pageId = readsPageBody(body);
    if (pageId) onPageRead(pageId);
  } catch {
    // The read has answered either way.
  }
};

/** Context captured per request and closed over by every tool. */
export interface McpServerContext {
  dispatch: Dispatch;
  /** The wiki's page-organization guidelines to put in `instructions`; `null` when the caller may not read them (no `pages:read`). */
  guidelines: string | null;
  /** Whether the caller may add attachments (`attachments:write`); without it the tools that do are not listed. */
  canUploadFiles: boolean;
  /** Called after a tool read a page's body; must not throw and is not awaited. */
  onPageRead?: (pageId: string) => void;
}

/** `initialize` instructions: Crowi's mechanics, plus the wiki's guidelines when the caller may read them. */
export const buildServerInstructions = ({ guidelines, canUploadFiles }: Pick<McpServerContext, 'guidelines' | 'canUploadFiles'>): string =>
  guidelines === null ? serverInstructions(canUploadFiles) : `${serverInstructions(canUploadFiles)}\n\n${formatWikiGuidelinesBlock(guidelines)}`;

/**
 * Build a per-request `McpServer` with the full tool catalog registered.
 * Stateless: a fresh server is connected to a fresh transport per request
 * by `attachMcp`.
 */
export const buildMcpServer = (ctx: McpServerContext): McpServer => {
  const server = new McpServer(SERVER_INFO, { instructions: buildServerInstructions(ctx) });
  const descriptors: ToolDescriptor[] = [
    ...pageTools,
    ...batchMoveTools,
    ...searchTools,
    ...(ctx.canUploadFiles ? attachmentTools : []),
    ...accessTools,
    ...accessPlanTools,
    ...accessRestoreTools,
    ...guidelinesTools,
    ...feedTools,
  ];

  for (const tool of descriptors) {
    // The SDK validates `args` against `tool.schema` before invoking the
    // callback, so `args` is the parsed input — invalid input never
    // reaches here (it is rejected at the MCP boundary as `isError`,
    // RFC §6). The handler return type (`McpToolResult`) is structurally
    // a `CallToolResult` but lacks the SDK type's `[x: string]: unknown`
    // index signature, so we cast at the registration boundary.
    const handler = async (input: Record<string, unknown>): Promise<McpToolResult> => {
      const args: Record<string, unknown> = { ...(input ?? {}) };
      if (tool.idempotencyKey === 'optional' && args.idempotencyKey === undefined) args.idempotencyKey = `mcp-${randomUUID()}`;
      const { errorMapper } = tool;
      const call = async (): Promise<McpToolResult> => {
        const resolved = tool.resolveInput ? await tool.resolveInput(args, ctx.dispatch) : args;
        const route = tool.routeFrom?.(resolved);
        // A copy: the body fields removed below must stay in `resolved` for the result shaping.
        const { path, rest } = splicePathParams(route?.path ?? tool.path, { ...resolved });
        const requestInfo = tool.requestFrom?.(resolved);
        if (requestInfo) {
          for (const key of requestInfo.omitFromBody) {
            delete rest[key];
          }
        }
        const init: DispatchInit = tool.kind === 'query' ? { query: rest as Record<string, string | number | boolean | undefined | null> } : { json: rest };
        if (requestInfo) {
          init.headers = requestInfo.headers;
        }
        let sent = init;
        if (route && tool.kind !== 'query') {
          // A variant's body is the value it gives, else only the fields it names; a variant with neither sends no body.
          const fields = route.body;
          const named = fields ? Object.fromEntries(fields.filter((field) => rest[field] !== undefined).map((field) => [field, rest[field]])) : undefined;
          sent = { ...init, json: route.json !== undefined ? route.json : named };
        }
        const body = await ctx.dispatch(route?.method ?? tool.method, path, sent);
        if (tool.readsPageBody && ctx.onPageRead) notifyPageRead(tool.readsPageBody, ctx.onPageRead, body);
        const shaped = tool.returnsOwnProfile ? body : reduceEmbeddedUsers(body);
        return tool.compose ? tool.compose(shaped, resolved, ctx.dispatch) : tool.resultMapper(shaped, resolved);
      };
      const guarded = tool.mapUnexpectedError
        ? () =>
            call().catch((err: unknown) => {
              if (err instanceof ApiToolError) throw err;
              throw new ApiToolError(500, { error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
            })
        : call;
      return runTool(guarded, errorMapper ? (err) => errorMapper(err, args) : undefined);
    };

    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
      },
      handler as Parameters<typeof server.registerTool>[2],
    );
  }

  return server;
};

/** Re-export the result helper so tool tables can build success results. */
export { okResult };

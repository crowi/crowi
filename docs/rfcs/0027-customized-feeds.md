# RFC-0027: Customized feeds

- **Status**: Draft
- **Created**: 2026-12-05
- **Related**:
  - RFC-0026 (Page role-based access control) — defines the access context, the single reader predicate, existence hiding, the absence of an administrator page-content bypass, and the rule that notification recipients are authorized for `READ` before delivery. A feed never evaluates permission itself; it ANDs the predicate that RFC defines.
  - RFC-0011 (Crowi MCP) — the tool descriptor model, in-process dispatch to the same Hono route, and the untrusted-output fence (§10.7) that feed tools reuse.
  - RFC-0012 (Crowi CLI) — command conventions, scope hints, and degrade-on-404 behavior that `crowi feed` follows.
  - RFC-0010 (OAuth 2.0 Provider and Personal Access Tokens) — the scope catalog and `scopeSatisfies`, extended here with `feeds:read` and `feeds:write`.
  - RFC-0022 (OAuth integration for external MCP connectors) — its read-only and read/write scope sets are amended so connectors can reach feed tools (§9 lists every affected location).
  - RFC-0020 (HTML Artifact Pages) — artifact pages appear in feed results as ordinary rows; no body is ever rendered by a feed.

## §0 Summary

A feed is a saved, shareable, structured filter over wiki pages that lists the matching pages by most recent update: for example "everyone's daily reports under `/user/*/memo/`", "recently updated pages written by the platform team", or "everything below `/projects/` that I last edited". A feed is private to its owner or shared with the whole workspace. Crowi stores only the definition. Every read returns a cursor-paged list ordered by `(updatedAt, _id)` descending. A definition without a keyword compiles, for the reader, into one MongoDB `find` over Page (followed only by by-id enrichment of the rows it returned). A definition with a keyword reads a newest-first candidate stream from the active search driver and applies the rest of the definition to those candidates in Page, keeping the driver's order, so the list is still exactly newest-updated first (§5.7).

The definition is JSON validated by a shared zod schema in `@crowi/api-contract`: path conditions (subtree prefix, segment glob, exact), hierarchy depth, author, last updater, author role, creation and update time windows, page type, and one keyword (`text`). It is not a query language and contains no user-supplied regular expression; the keyword is handed to the search driver as its query, so its matching is the driver's (§4.2). The schema carries a `schemaVersion` so later clauses are additive.

Permission is one predicate ANDed into the same query; for a keyword feed the same access context also yields the authorization filter the search driver applies, and the predicate is then the final check on every candidate (§5.7). The predicate comes from the authorization boundary of RFC-0026 (the list read filter of `readViewer`, which answers under whichever authority the deployment is on, legacy grants or the policy model) and is built from the reader's access context at request time, never from the feed owner's. Sharing a feed shares the definition and never any page: two readers of one shared feed receive different items when their permissions differ, and an unknown feed and a feed not shared with the reader are the same `404`.

The HTTP API (`/feeds` CRUD, `/feeds/{id}/items`, `/feeds/preview`, `/feeds/schema`), the MCP tools, and the `crowi feed` CLI commands are thin wrappers over one contract. An AI is the expected author of feeds, so authoring is a first-class workflow (describe the schema, preview, save, read), not an add-on. The evaluation function is deterministic given the definition, the reader's access context, an evaluation time `now`, a cursor, and a limit (and the database, and for a keyword feed the search index, at call time), and it supports a `since` cursor, so a later notification stage can re-evaluate a feed once per recipient and decide what is new. Notifications themselves are out of scope.

The feature targets the Crowi 2.5 minor release. Every metadata condition is on data that the Page collection holds directly, so a feed without a keyword never touches the search plugins. The keyword condition goes through the active search driver, which gains an optional newest-first, cursor-paged mode in the plugin contract (§12.2); a driver that does not offer that mode cannot serve keyword feeds, and the feed says so instead of returning a wrong list. The keyword part rides on the RFC-0026 search authorization filter, which the plugin contract already carries, and is the last phase before the 2.5 tag (§14).

## §1 Motivation and current-state inventory

People want "what is new in the places I care about" without opening each place. Today the closest tools are the page list, the recent-pages command, and search, and none of them can be saved or shared.

| Existing facility | What it offers | Why it is not a feed |
| --- | --- | --- |
| `GET /pages` with `path_prefix`, `user`, `sort` (`packages/api-contract/src/schemas/page.ts:245-249`, `:278`) | A creator filter and one literal prefix, bounded `limit`/`offset`, `updatedAt` newest-first by default | One literal prefix only (no glob, no depth, no last updater, no dates), `offset` paging, and nothing is persisted or shareable. The CLI `crowi recent` (`packages/cli/src/commands/recent.ts`) is a thin wrapper over it. |
| `GET /search` (`packages/api/src/hono/handlers/search.ts:91`, `:94`) | Keyword search with `tree` and `type` | `q` is required, results are ordered by relevance (`packages/plugin-api/src/registries/search.ts:114`), and the handler answers `SERVICE_UNAVAILABLE` when no search plugin is installed (`search.ts:77`). |
| Page-level `watch` and notifications | Per-page activity | Subscribes to pages one at a time; there is no condition over a set of pages. |

Why feeds are not built on the search path (the keyword condition alone uses it, §12.2):

- Availability is not the reason. The Mongo search driver is always loaded (`IMPLICIT_DEFAULT_PLUGINS`, `packages/runner/src/config-file.ts:67`), so some driver is always present. But only the driver selected by `search.driver` runs, so on an Elasticsearch or OpenSearch install a feed built on search would read that engine's copy of the page data, not the Page collection.
- The plugin-facing `SearchQuery` (`packages/plugin-api/src/registries/search.ts:86`) has `q`, paging, `pathPrefix`, `viewer`, the RFC-0026 authorization filter (`authorization`, a `SearchAuthorizationFilter`, `:68`, `:106`), and grant types; it has no sort option and no cursor. `SearchableDoc` (`:6`) carries no author-role, depth, or last-updater field, and the indexed `meta` holds only the creator's username, grant data, counts, and two timestamps (`packages/api/src/util/page-search-index.ts:102-110`). Pages that are drafts, deleted, WIP, deprecated, transitional, or redirects are removed from the index (`page-search-index.ts:24-25`, `:59`).
- Evaluating the metadata conditions there would put author role, depth, last updater, and every later metadata clause into the plugin contract, three driver projections (`docToEsSource` and the rebuild path in `packages/plugin-search-elasticsearch/src/driver.ts`, the OpenSearch driver, and the Mongo driver's live regex in `packages/plugin-search-mongo/src/query-builder.ts`), and the mapping files, with a reindex for each new clause. The keyword condition needs much less from the contract: a time sort, a keyset cursor, and an upper time bound, all optional fields (§12.2).
- Index lag makes "what is new since X" unreliable, which is the property the notification stage needs most. Metadata-only feeds therefore never read the index; keyword feeds bound their reads by a settle window so a newest cursor never passes a page that is not yet indexed (§5.7).
- A keyword is the one condition that the index answers and the Page collection cannot answer cheaply, so a keyword feed takes its candidate order from the driver and checks every other condition against Page.

What a feed can reuse because it lives on the Page document:

- Page already stores `path` (unique, indexed), `creator` and `lastUpdateUser` (both indexed), `status`, `redirectTo`, `createdAt`, and `updatedAt` (`packages/api/src/models/page.ts:870-879`, `:902-903`). `updatedAt` has no default and no index; the only compound index is `{ creator: 1, status: 1, createdAt: -1 }` (`page.ts:954`). Neither a stored depth nor an ancestor array exists, and RFC-0026 §17 forbids introducing one for authorization.
- The reader filter for page lists already exists: `readViewer(crowi, actorId, level, { lifecycle })` (`packages/api/src/service/page-authorization-read.ts:239`) returns a `PageViewer` whose `readFilter` is the whole list and count filter for one reader (no redirect stub, no page in an access-policy transition, the authorization clause, the lifecycle clause), under legacy or model authority alike. `readSearchViewer` (`:265`) returns the same viewer plus the authorization sets a search driver filters with. `visiblePageStatusOr` (`models/page-visibility.ts:69`) admits the viewer's own drafts, which a feed does not want (§5.1).
- The Mongo search driver already defines page types by path shape: `portal` is a path ending in `/` outside `/user/`, `user` is the `/user/` prefix, and `public` is the rest (`typeFilter`, `packages/plugin-search-mongo/src/query-builder.ts:110-124`). That code lives in a plugin package that `packages/api` cannot import, and the Page model's own `isPortal()` (`packages/api/src/models/page.ts:856-858`, `:989-990`) means "ends in `/`" with no `/user/` exception.
- List reads already exclude the heavy fields: `PAGE_LIST_PAGE_SELECT` drops `yjsState` (the persisted collab snapshot, which can approach the 16MB document limit) and `PAGE_LIST_REVISION_SELECT` drops the revision body, AST, and meta (`packages/api/src/util/page-list-projection.ts`). `GET /pages` applies both (`packages/api/src/hono/handlers/page.ts:757`, `:761`) before `populatePageRelationData` (`packages/api/src/util/page-response.ts:118`).
- Row serialization for lists is `PageListRowSchema` (`packages/api-contract/src/schemas/page.ts`), shared with bookmarks and `GET /pages`.
- A per-user saved-object precedent exists: `packages/api/src/models/bookmark.ts:38-52` (a model factory with per-user indexes, registered in `models/index.ts`).
- Routes outside `/pages/*` install `createJwtAuth(crowi)` on their own path (`search.ts:91`) and then `applyScope` (`packages/api/src/hono/middleware/require-scope.ts:54`); ownership checks, where a route needs them, live in the handler.

State of authorization. The RFC-0026 implementation is on main: Roles, memberships, page access policies and `PageAuthorizationService` (`packages/api/src/service/page-authorization.ts:183`) exist, and every page read goes through it. A deployment runs under one authority at a time, the legacy `grant` rule until its administrator completes the cutover and the policy model after it (`readRequestAuthority`, `packages/api/src/service/page-authorization-evaluator.ts:55`). The list read filter (`readViewer`) and the search authorization sets (`readSearchViewer`) already answer for whichever authority is in effect, so a feed takes them as they are (§5.2) and nothing in the feed design changes at a deployment's cutover. Roles exist only under the policy model: under legacy authority the role routes answer `POLICY_MODEL_REQUIRED` (`hono/handlers/access-roles.ts`), and so does the feed's `roles` condition (§4.3).

MCP and CLI surfaces to extend:

- The MCP tool list is built in `buildMcpServer` as `[...pageTools, ...searchTools, ...attachmentTools]` (`packages/api/src/mcp/server.ts:159`). A tool is a `ToolDescriptor` (`server.ts:89-103`) whose `method` is `'GET' | 'POST' | 'PUT' | 'DELETE'` (`server.ts:95`) and whose `scope` is documentation only; dispatch calls the same Hono route with the caller's `Authorization`, so the route owns authorization. Cross-cutting guidance lives in `SERVER_INSTRUCTIONS` (`server.ts:42`).
- Untrusted text is fenced with `generateNonce` and `wrapUntrusted` (`packages/api/src/mcp/result.ts:51`, `:63`).
- CLI commands are commander modules registered in `packages/cli/src/cli.ts`; `search.ts` validates its arguments with the contract schema before the round trip and maps a 503 to a distinct exit code.

## §2 Goals and non-goals

### §2.1 Goals

- Let a user save a structured filter over pages and read matching pages newest first, privately or shared with the workspace.
- Guarantee that no reader ever receives an item for a page the reader cannot `READ`, whoever owns or shares the feed, and that denial is indistinguishable from absence.
- Make authoring by an AI the primary path: a self-describing schema, a preview that persists nothing, validation errors that name the field and the allowed values, patch-style updates, and MCP tools and CLI commands that map one to one onto the HTTP contract.
- Make evaluation deterministic and re-runnable under any reader's access context, with a `since` position, so notification fan-out can be built later without changing the definition or the evaluator.
- Read page metadata from the Page collection whichever search driver is active, with any storage driver, and with no per-feed index, fan-out, or materialized result.
- Let a feed combine one keyword with the metadata conditions and still list the matches exactly newest-updated first, through an additive change to the search plugin contract that existing callers and third-party drivers can ignore.
- Stay portable to a relational store: one table for feeds, the definition as one JSON column, no `$graphLookup`.

### §2.2 Non-goals

- Notifications, digests, unread counts, or per-user last-seen state. Only the evaluation contract is made notification-ready (§5.5).
- Relevance ordering of feed items, more than one keyword per definition, and a keyword in `exclude` (§4.1, §12.2).
- Arbitrary nested AND/OR trees, user-supplied regular expressions, or a text query language. The keyword string is not parsed by Crowi; it is passed to the active driver unchanged (§4.2).
- Role-targeted sharing of a feed (only private and workspace-wide in version 1).
- RSS or Atom URLs. They would need a per-user secret in the URL and a second credential type.
- Folding feeds into the search UI.
- Changing page visibility or the RBAC model, or changing the search plugin contract beyond the optional fields in §12.2.

## §3 Model and overview

A feed's fields are listed in §6. The definition is the only thing that describes pages; pages are never stored on, or referenced from, a feed.

```mermaid
erDiagram
  USERS ||--o{ FEEDS : owns
  FEEDS }o..o{ ROLES : "named in definition; no stored row"
  FEEDS }o..o{ PAGES : "evaluated at read; no stored link"
```

Evaluation of `GET /feeds/{id}/items`:

```mermaid
sequenceDiagram
  participant C as Client (web, CLI, MCP)
  participant H as Feed handler
  participant F as Feed store
  participant A as Authorization boundary
  participant P as Page collection
  participant S as Search driver
  C->>H: GET /feeds/{id}/items (bearer, cursor, limit)
  H->>H: jwtAuth, feeds:read, pages:read
  H->>F: load feed by id
  F-->>H: feed, or not visible to reader
  Note over H: not visible, unknown, or deleted: one identical 404, before any page is touched
  H->>A: build reader predicate (reader access context)
  A-->>H: Page filter at READ
  H->>H: compile stored definition (viewer, role members, now)
  alt definition has no text condition
    H->>P: one find with the §5.1 filter, list projection, sort, limit+1
    P-->>H: rows
  else definition has a text condition (§5.7)
    loop until the page is full, the stream ends, or the scan bound is reached
      H->>S: query(keyword, path hint, authorization filter, time sort, after, upper bound)
      S-->>H: hits in (updatedAt, id) order, continuation
      H->>P: find the hit ids with the §5.1 filter
      P-->>H: rows, kept in hit order
    end
  end
  H->>P: enrich the returned rows by id
  H-->>C: items, nextCursor, newestCursor
```

Deciding the feed's visibility before any page query means a feed the reader cannot see cannot be told apart from a missing one by timing or by anything a page query would reveal. Usernames and roles were resolved to ids when the definition was saved (§4.2, §4.3), so at read time only `viewer`, role members, and `within` windows are resolved. The reader predicate comes from the reader of this request, not from the feed's owner, and sits inside the `find` filter rather than running over its results, so the `limit` applies after permission. If the predicate were applied after the limit, a reader would get short or empty pages and could count hidden pages by the shortfall. A keyword feed keeps the same property differently: the driver applies the same authorization filter before it orders and pages its hits (RFC-0026 §6), so pages the reader cannot read never occupy a candidate slot, and the Page check afterwards is the final authority rather than the primary filter (§5.7).

## §4 Definition grammar

### §4.1 Shape

```ts
type FeedDefinition = {
  schemaVersion: 1;
  match: Condition[];      // all must hold (AND); at least one
  exclude?: Condition[];   // none may hold
  sort: { by: 'updatedAt'; dir: 'desc' };   // the only sort in version 1; kept as a field so later versions can add keys
};

type Condition =
  | { field: 'path'; op: 'prefix' | 'glob' | 'exact'; values: string[] }
  | { field: 'depth'; min?: number; max?: number }
  | { field: 'author'; users?: string[]; viewer?: true; roles?: string[] }
  | { field: 'lastUpdater'; users?: string[]; viewer?: true }
  | { field: 'createdAt' | 'updatedAt'; after?: string | { within: string }; before?: string }
  | { field: 'type'; in: ('portal' | 'public' | 'user')[] }
  | { field: 'text'; query: string };   // in `match` only, at most once (§4.2, §5.7)
```

Conditions combine as: the page must satisfy every `match` condition and no `exclude` condition. Inside one condition, listed values are alternatives (OR); in `author` and `lastUpdater` the selectors are alternatives too, so `{ users: ['alice'], viewer: true, roles: [r] }` matches a page by Alice, by the reader, or by a member of `r`. There is no nesting. This covers the use cases in §0 (one subtree pattern, a set of people, a time window, minus a few places), it can be validated field by field, and an AI can patch it without reasoning about precedence.

Validation rules, enforced by the contract schema and again by the evaluator. Every rule failure is a `VALIDATION_ERROR` naming the field path:

- Every object is strict: an unknown key (a typo such as `minimum` or a singular `value`) is rejected, never dropped.
- `text` may appear only in `match` and at most once. Its `query` is trimmed and must then be 1 to 200 characters. A `text` condition in `exclude`, a second `text` condition, and an empty or whitespace-only `query` are each rejected. When the active search driver does not offer the time-sorted mode (§12.2), saving or previewing a definition with `text` is a `VALIDATION_ERROR` naming the clause and saying that the server's search driver cannot serve keyword feeds. Until the keyword phase ships (§14), `text` is rejected the same way, as `roles` is before RBAC (§4.3).
- Every array has at least one element: `match`, `values`, `in`, `users`, `roles`. `exclude` may be omitted but not empty. The rule is about the arrays as written; the member set that a `roles` entry resolves to at evaluation may be empty and is never rejected (§4.3).
- `author` and `lastUpdater` need at least one selector. `createdAt` and `updatedAt` need at least one of `after` and `before`; when both are instants, `after` is earlier than `before`.
- `depth` needs `max`, or `min` of at least 1; `min` and `max` are between 0 and 32 and `min` is not greater than `max`.
- At most 20 conditions in `match` and `exclude` together; at most 50 values per condition; a path value at most 512 characters and 12 segments; `within` a positive integer of 1 to 3650 followed by `h`, `d`, or `w`; the serialized definition at most 16 KiB.
- No control characters. The feed's `name` and `description` (§6), every `path` value, and `text.query` must not contain any C0 control character (U+0000 to U+001F, which includes tab, line feed, and carriage return), U+007F, or any C1 control character (U+0080 to U+009F). Every one of these fields is single-line: `description` does not admit a line break either, so the rule has no per-field exception. `text.query` is checked as sent, before trimming, so a leading or trailing tab or newline is rejected rather than trimmed away. The rule is one refinement exported from `@crowi/api-contract` and applied to all four fields in the request schemas there, so the HTTP routes, the MCP tools (which dispatch to those routes), and the CLI (which validates with the same schemas before the round trip, §10.2) enforce the same rule. The attachment filename schema rejects control characters the same way (`packages/api-contract/src/schemas/attachment.ts:323`).

These rules guarantee that every valid metadata condition compiles to a real filter clause and none compiles to "no clause", so a condition means the same thing in `match` and, negated, in `exclude`. Only a `roles` selector can compile to an empty `$in`, and it does so on purpose: a role that does not resolve for the reader, or a role with no members, contributes an empty member set (§4.3). An empty set is still a real clause with a fixed meaning: on its own it matches nothing in `match` and excludes nothing in `exclude`, and the other selectors of the same condition (`users`, `viewer`) are unaffected because selectors are alternatives. A role that does not resolve also marks the response `degraded` (§4.3, §5.1), so it is never a silently wrong result. A validation rule that rejects an empty compiled `$in` would make such a feed fail for every reader instead of degrading for the one reader it affects, and is not to be added. `text` is the exception in the other direction: it selects the candidate stream (§5.7) rather than compiling to a Page clause, which is why it is never negated and never repeated.

### §4.2 Condition semantics

`path`. A path pattern is an absolute path whose segments are literals, or, for `glob`, the single-character segment `*`. `*` is a wildcard only when it is an entire segment of a `glob` value; any other `*` (in `prefix` or `exact`, or inside a segment such as `2026-*` or `**`) is a validation error. Nothing is lost by rejecting it, because a page path cannot contain `*` (`Page.isCreatableName`, `packages/api/src/models/page.ts:1238-1240`). There are no character classes.

- `exact` matches the page whose path equals the value. A trailing slash is significant because `/a/b` and `/a/b/` are different pages (a portal path ends in `/`).
- `prefix` and `glob` select a subtree: the page at a matching path and every page whose path lies below one. A trailing slash on the value is ignored. `*` matches exactly one non-empty segment. Both are case-sensitive, like paths.
- The headline pattern `/user/*/memo` therefore selects `/user/alice/memo`, `/user/alice/memo/2026/12/05/standup`, and every other user's equivalent, and never `/user/alice/notes/memo`. The pattern `/user/*/memo/*` selects the same subtree minus the pages at `/user/alice/memo` and `/user/alice/memo/` themselves. Combine a pattern with `depth` to select a level.
- `GET /pages?path_prefix` is a raw string prefix (`new RegExp('^' + escapeRegExp(path_prefix))`, `packages/api/src/hono/handlers/page.ts:733`; contract text at `packages/api-contract/src/schemas/page.ts:278-283`): `/team` matches `/team`, `/team/x`, and also `/teamwork`, and `/team/` does not match `/team`. A feed `prefix` differs in three ways: it is segment-bounded (`/team` matches `/team`, `/team/`, and `/team/x`, never `/teamwork`), it ignores a trailing slash on the value (`/team/` and `/team` select the same subtree), and the `glob` form adds one-segment wildcards. Both include the page at the prefix itself.
- Compilation builds the anchored expression from the validated segments only: each literal is escaped with the regex-escaping helper the model already uses for path prefixes (`escapeRegExp`, `packages/api/src/models/page.ts:1747`), `*` becomes `[^/]+`, and the tail is `(?:/.*)?$`. Because the expression is anchored with a literal head, MongoDB can bound the `path` index scan by the leading literal segments. Every repeated group in a compiled expression (here and in `depth`) begins with a literal `/` that its body `[^/]+` cannot match, so the way a path splits into groups is unique and matching time is linear in path length (no catastrophic backtracking).

`depth`. The number of non-empty path segments: `/a/b` and `/a/b/` have depth 2 and `/` has depth 0. `min` and `max` are inclusive. Depth is not stored; it compiles to one anchored expression over `path`:

| Given | Expression | Meaning |
| --- | --- | --- |
| `min: n` (n ≥ 1) | `^(?:/[^/]+){n}` | at least n segments; anything may follow |
| `max: m` | `^(?:/[^/]+){0,m}/?$` | at most m segments, optional trailing slash |
| `min: n, max: m` | `^(?:/[^/]+){n,m}/?$` | between n and m segments |
| `max: 0` (or `min: 0, max: 0`) | `^/$` | the root page only |

`min: 0` without `max` would match every page and is rejected (§4.1).

`author` and `lastUpdater`. `author` matches `Page.creator`, `lastUpdater` matches `Page.lastUpdateUser`. Pages whose `lastUpdateUser` is unset (legacy pages, `page.ts:877-879`) never match a `lastUpdater` condition. `lastUpdateUser` is "who last wrote this page", not "who last edited its body": a rename or subtree move sets it to the person who moved the page, and a body-rewrite migration leaves it unchanged (§5.4). The wire form names users by username. The server resolves each username to a user id when the definition is saved (and when a preview is evaluated) and stores the id, because deleted users are tombstoned and their username can be claimed by a different person later (`packages/api/src/models/user.ts:28-45`); a stored username would silently retarget. Resolution admits only users whose profile any user may already look up, that is status `ACTIVE` or `SUSPENDED`, the same set the user handlers expose (`isViewableUserStatus`, `packages/api/src/hono/handlers/user.ts:67`). An unknown username and one belonging to an invited, pending-approval, or deleted account produce the same validation error naming the field and value, so a feed cannot probe which non-public accounts exist. That predicate is today a closure local to the user handler; it moves to the User model as one exported helper that both handlers use. Responses render the current username of each stored id (or the "deleted user" tombstone). `viewer: true` means "the reader of this request" and is the only variable in the language (§7.3). `roles` is defined in §4.3.

`createdAt` and `updatedAt`. `after` and `before` take an ISO-8601 instant; `after` also takes `{ within: '7d' }`, which is evaluated against the evaluation time `now` (§5.1), so a saved "last week" feed stays "last week". Pages with no `updatedAt` value (the field has no default, `page.ts:903`) never match an `updatedAt` condition. `createdAt` is the time the page document was first created, not the time it was published. A page started in the web editor is created as a draft when the editor opens (`packages/api/src/hono/handlers/draft.ts:157`), and publishing on the first save changes only its status (`packages/api/src/service/page-history/commands/publish-draft.ts:35-37`) while that save moves `updatedAt` (`packages/collab/src/save-flow.ts:482`, `:611`). A page opened on Monday and published on Thursday therefore has a Monday `createdAt`, and a `createdAt` window that starts after Monday excludes it. For that reason `createdAt` is a filter only in version 1: it is neither a sort key nor the key of a cursor or `since`, so it cannot make a poller skip a page. The schema description, `GET /feeds/schema`, and the MCP tool text state the draft-open meaning next to the `createdAt` condition. A publish-time key can be added later in a new `schemaVersion`; the time is already recorded by the `draft_published` page-history event (`packages/api/src/models/page-history-event.ts:33`).

`type`. `portal`, `public`, and `user` keep the meaning the search driver gives them (`typeFilter`, `plugin-search-mongo/src/query-builder.ts:110-124`): a portal path ends in `/` outside `/user/`, user pages are under `/user/`, and public is the remainder. This differs from `Page.isPortal()` (`packages/api/src/models/page.ts:856-858`, `:989-990`), which counts `/user/alice/` as a portal; a feed's `portal` never includes a user-namespace path ending in `/`. Because `packages/api` cannot import the plugin, the classification is defined once in `packages/api/src/util/page-type.ts` (`pageTypeOfPath(path)` and the matching `pageTypeFilter(type)`), which the feed compiler and any later caller in the api use; `Page.isPortal()` keeps its own broader meaning.

`text`. The trimmed `query` is passed unchanged to the active search driver as its `q`, and a page matches when that driver returns it for the query. Crowi does not parse the string, so what matches is the driver's behavior, and the schema description, `GET /feeds/schema`, and the MCP tool text say so:

- The Mongo driver matches the string as one case-insensitive literal substring of the path or of the current revision's body, with every regular-expression metacharacter escaped (`keywordRegex`, `packages/plugin-search-mongo/src/query-builder.ts:63-76`); an artifact page matches by path only (`packages/plugin-search-mongo/src/driver.ts:148`).
- The Elasticsearch and OpenSearch drivers split the string into words that must all match the analyzed path or body, treat `"…"` as a phrase, and treat a leading `-` as an exclusion (`parseQuery`, `packages/plugin-search-elasticsearch/src/parse-query.ts:58-73`; `buildSearchBody`, `packages/plugin-search-elasticsearch/src/query-builder.ts:169-172`; the OpenSearch driver has the same parser, `packages/plugin-search-opensearch/src/parse-query.ts:58`, `query-builder.ts:176-177`). Matching follows the configured analyzer, so the same string can match different pages than on Mongo.
- The index holds only what the indexer writes: no drafts, deleted, WIP, deprecated, transitional, or redirect pages (`packages/api/src/util/page-search-index.ts:24-25`, `:59`), and an empty body for artifact pages (`:96-101`). A save whose revision body is empty writes nothing to the index (`:76-78`), so on those drivers the page keeps whatever entry it had until the next save or rebuild.

A `text` condition does not rank: matches are listed by `updatedAt` like every other feed. A page with no `updatedAt` never matches a `text` condition (§5.7), the same rule as for an `updatedAt` condition.

### §4.3 The `roles` condition

`roles` on `author` means "the page's creator is a member of one of these roles", resolved when the feed is evaluated, using the role membership of RFC-0026 (§5 of that RFC). It selects people, not permissions. It never means "pages that role can read": that would turn a feed into a policy-introspection tool that leaks access control lists, and it is not offered.

A role can only be referenced if the reader can see it, for the following reason. A feed that filters by role X lets its reader learn that the authors of the pages it returns are members of X. Allowing a reader to name a role whose membership they may not see would therefore disclose that membership. The rule:

- At save and at preview, each role must be visible to the caller. A role that does not exist and a role the caller cannot see produce the same validation error, so role existence is not an oracle.
- A visible role is stored by id, not by name, so renaming a role does not break a feed.
- When another reader loads a shared feed that names a role that reader cannot see, the response redacts that entry (the role's name is replaced by a `hidden` marker, never omitted), the evaluation treats it as an empty member set (an empty `$in`, below), and the response carries `degraded` (§5.1) listing the path of the unevaluated clause. The reader is told the feed is not fully evaluable for them; a silent empty result would be a wrong answer the reader cannot detect. The marker names the clause, not the role or its members.
- The same rule covers every stored role id that does not resolve, at read time, to an active role the reader can see: a role that has since been deactivated (RFC-0026 never removes a role; deletion makes it inactive under an `inactive:` identity, §5 of that RFC), a role hidden from this reader, and a role the owner could see at save time but no longer can (the owner's own reads are then degraded too). A deactivated role and a hidden role are therefore indistinguishable to the reader, as they are at save time.
- `everyone` cannot be named in `roles`. RFC-0026 gives it implicit membership (§2.1 of that RFC) rather than membership rows, so "the author is a member of `everyone`" adds no condition; a definition that wants every author omits the `author` condition. Naming it is a validation error.
- A role's members are its membership rows, whatever the members' account status, because a suspended or deleted member still wrote the pages they wrote. The member ids compile into one `creator: { $in: [...] }` clause. That set may be empty, and the compiler emits the empty `$in` rather than rejecting it or dropping the clause: a role that does not resolve for the reader (hidden or deactivated, above) is evaluated as the empty set and the response is `degraded`; a role the reader can see that has no members is also the empty set, and that result is correct as it stands, so it is not `degraded` (under the visibility rule proposed below, only an administrator can see a role with no members, since a member always sees their own role). Either way the selector matches no page, so in `match` the condition is left with its other selectors (and matches nothing when `roles` is its only selector) and in `exclude` it excludes nothing through that selector (§4.1). A member set is bounded by the number of accounts, which at the deployment size this RFC targets (§5.6) is at most a few hundred, so no separate cap is set. A `hidden` marker is not a valid value at save, so an owner who replaces the definition must drop or replace that entry.
- Role names reach the author through `GET /feeds/schema`, which returns the roles visible to the caller (§8).

RFC-0026 defines role and membership administration behind the administrator boundary (§9) and lets a `MANAGE` holder bind roles to a page (§13); it offers no role directory for ordinary users. The visibility rule follows the reads main already has: a caller sees the active roles they are a member of (`readOwnRoleNames`, `packages/api/src/service/page-access/active-roles.ts:19`, the source of `GET /me/roles`), and an administrator sees every role, as role administration does (`readAdminRoleList`, `service/page-access/admin-role-reads.ts:150`). The feed adds no wider read (OQ-1 in §15). Whatever that rule is, role visibility and membership are read from the database on every evaluation, so a membership change takes effect on the next read with no stored state.

Roles are in effect only under the policy-model authority. On a deployment still under legacy authority, a definition containing `roles` is rejected with a validation error that says role conditions need page access policies, and the schema's role listing is empty. After the deployment's cutover the same schema version accepts it; no definition migration is involved.

## §5 Evaluation contract

### §5.1 What a query is

```ts
evaluateFeed(input: {
  definition: FeedDefinition;
  reader: AccessContext;      // built by the server from the authenticated identity
  now: Date;                  // evaluation time for `within`; the HTTP routes set it to the request time
  limit: number;              // 1..100
  cursor?: FeedCursor;        // continue towards older items
  since?: FeedCursor;         // only items strictly newer than this position
}): Promise<{
  items: PageListRow[];
  nextCursor?: FeedCursor;    // present when more items may remain inside the window (§5.4, §5.7)
  newestCursor?: FeedCursor;  // only when `cursor` is absent: the first item's position (§5.4; the empty case of a keyword feed is in §5.7)
  degraded?: { clauses: string[] };
}>
```

`now` is an input so that a caller that evaluates one definition many times (a notification fan-out, a test) can pin it. No HTTP route accepts it from the client; every route passes the request time.

For a definition without `text`, the evaluator makes one `find` on Page and never calls the search driver. Its filter is the conjunction of:

1. The reader predicate (§5.2).
2. Page lifecycle: `redirectTo` is null, and `status` is null or `published`. Drafts (including the reader's own), deleted, WIP, deprecated, and transitional pages are excluded, mirroring what the search index excludes (`page-search-index.ts:24-25`). This is stricter than `visiblePageStatusOr`, which admits the reader's own drafts (`page.ts:101-108`); a feed lists published pages only.
3. The compiled `match` conditions, and the negation of each `exclude` condition.
4. The cursor and `since` bounds (§5.3).

The query sorts by `(updatedAt desc, _id desc)` and takes `limit + 1` rows to detect `nextCursor`. It selects with the list projection that `GET /pages` uses (`PAGE_LIST_PAGE_SELECT`, so `yjsState` is never loaded) and populates the revision with `PAGE_LIST_REVISION_SELECT` (`packages/api/src/util/page-list-projection.ts`); the returned rows are then enriched by id through `populatePageRelationData` and serialized as `PageListRow`. Those follow-up reads touch only rows the `find` returned, so they cannot add a page. The query carries a `maxTimeMS` bound chosen at implementation, so a pathological definition degrades to a `503` rather than holding a connection.

For a definition with `text`, the same filter (all four parts, with the compiled `match` minus the `text` clause) is applied to the candidates the search driver streams, as §5.7 describes; projection, enrichment, and serialization are the same.

The response has no `total`. A feed is read as a stream, a count needs a second scan, and the only count that would be correct is the one computed with the same predicate. A total can be added later without changing the contract; a raw count minus dropped rows would be wrong and is never returned.

### §5.2 Reader predicate

The feed compiler calls one function and treats its result as an opaque Page filter:

```ts
interface ReaderPredicate {
  readableFilter(reader: AccessContext): Promise<Filter<Page>>;
}
```

The filter is the `readFilter` of `readViewer(crowi, reader, 'read', { lifecycle: 'live' })` (`page-authorization-read.ts:239`), the same filter page lists use. Under the policy model it carries the admitted effective-policy ids, the exact-Page link-claim clause, and the exclusion of pages in an access-policy transition (RFC-0026 §6); under legacy authority it carries the legacy grant rule with the same transition and lifecycle clauses. The feed never builds that filter from policy ids and does not know the claim clause exists; it takes the whole filter or nothing. There is no administrator branch, so an administrator evaluating a feed receives exactly the items an equivalent non-administrator with the same grants receives.

A deployment's cutover changes what `readViewer` returns and nothing in the feed. Post-filtering after the query is never used as a primary strategy, for the reason RFC-0026 §6 gives (wrong page sizes and counts). For a keyword feed the primary filter is the backend-neutral search authorization filter that the api computes from the same access context and passes to the driver (RFC-0026 §6); the reader predicate applied to the candidates in Page is the final authority, as API hydration is for search.

The access context is built by the server from the credential; it is never taken from a request body, a cursor, a feed, or a plugin. A caller who is an MCP client is evaluated as the user the token belongs to, with that token's scopes, and never as an administrator.

### §5.3 Cursor

A cursor is an opaque base64url string encoding `(updatedAt, id)` with a short format tag, where the `updatedAt` value is a date or null. It is a position, not a filter: the server decodes it with a strict schema, rejects anything malformed with a validation error, and uses it only to add a position bound to the query that is already restricted by the reader predicate. A forged or stale cursor can therefore only select a different position inside the caller's own authorized result. It is not signed and does not need to be.

The order is total. Pages with an `updatedAt` come first, by `(updatedAt desc, _id desc)`; pages without one (legacy rows; the field has no default, `page.ts:903`) come after all of them, by `_id desc`, which is where MongoDB puts null and missing values on a descending sort. Because `$lt` and `$gt` never match null or missing fields, the bounds name the undated tail explicitly (`k` is `updatedAt`, `{ k: null }` matches both null and missing):

| Bound | Dated position `(v, id)` | Undated position `(null, id)` |
| --- | --- | --- |
| `cursor` (strictly older) | `$or: [{ k: { $lt: v } }, { k: v, _id: { $lt: id } }, { k: null }]` | `{ k: null, _id: { $lt: id } }` |
| `since` (strictly newer) | `$or: [{ k: { $gt: v } }, { k: v, _id: { $gt: id } }]` | `$or: [{ k: { $ne: null } }, { k: null, _id: { $gt: id } }]` |

A dated `since` therefore never returns an undated page. A keyword feed never lists undated pages at all (§5.7), so its cursors are always dated. Page creation sets both timestamps (`page.ts:2216-2217`, `handlers/draft.ts:157-158`), so new pages never join the undated tail.

### §5.4 `since` and "new"

`since` is a cursor from an earlier response (typically `newestCursor`). With `since` set, the evaluator considers only the window of items strictly newer than that position and returns them in the same newest-first order, `limit` at a time, so the window's items are exactly the prefix of the unconstrained list above that position (at the same `now`). Paging inside the window works as everywhere else:

- `nextCursor` is present when more items remain inside the window, and absent once the page reaches the `since` boundary. A request with both `cursor` (from `nextCursor`) and the same `since` continues towards the boundary and never past it.
- `newestCursor` is returned only by a request without `cursor`, and only when it returns at least one item; it is the position of that first item. The one exception is a keyword feed's empty page that stopped at the scan bound, which returns the upper-bound position (§5.7). A request with `cursor` starts in the middle of the list, so its first item is not the newest and no `newestCursor` is returned.
- An empty first page that reached the end of the window returns neither cursor; the caller keeps the `since` it already had. A keyword feed adds one case: a page that ends at the scan bound can be short or empty and still carries `nextCursor`, and when empty also the upper-bound `newestCursor` (§5.7).

A poller therefore reads the first page with `since`, keeps that page's `newestCursor`, follows `nextCursor` with the same `since` until it is absent, and only then uses the kept `newestCursor` as its next `since`. A poller that stores `newestCursor` after a truncated first page and does not follow `nextCursor` skips the items in between.

What "new" means is page-level: a page is new when it is created, published, or edited again, and then appears once, at its latest position. Edits do not produce separate events.

Limits stated for the consumer:

- A permission change or a path change makes pages appear or disappear from a reader's feed without producing a new item; there is no backfill.
- Some writes keep `updatedAt` unchanged on purpose. Body-rewrite migrations pass `preserveTimestamps` to `pushRevision` (`packages/api/src/models/page.ts:331`, applied at `:2157-2160`), which keeps both `updatedAt` and `lastUpdateUser`, so migrated pages keep their previous `lastUpdater` match. Moves are the other case: `renameTree` defaults `preserveUpdatedAt` to true (`page.ts:2643`, passed per page at `:2678`), while a single-page `rename` bumps `updatedAt` unless the option is passed (`page.ts:2541`, `:2548-2549`). A page that enters a feed's path through a subtree move, or becomes readable after a permission change, is therefore invisible to `since` unless its `updatedAt` moves, and a notification built on `since` will not announce it. That is the intended meaning of "new activity", and it is stated so the notification stage does not assume otherwise.
- Every rename, including a subtree move that keeps `updatedAt`, sets `lastUpdateUser` to the person who moved the page (`page.ts:2549`). After a move, a `lastUpdater: alice` feed no longer lists the moved pages Alice had last edited, and a `lastUpdater` feed for the mover lists them at their old `updatedAt` positions. A `lastUpdater` condition means "last wrote this page document", and the schema description says so.
- Position comparison uses `(updatedAt, _id)`. A save that commits later with an `updatedAt` older than a cursor already handed out (for example after clock skew between replicas) can be missed by `since`. At the intended scale this is accepted; a notification stage that wants a guarantee can subtract a safety margin from `since`.
- A keyword feed lists a page only once the page is in the search index and its `updatedAt` is older than the settle window. A newly edited page therefore appears in a keyword feed up to one settle window later than in a metadata-only feed, and a page whose index write failed is missing until the index is rebuilt (§5.7).

### §5.5 Notification readiness

A later notification stage needs three properties, all provided by the contract above and none requiring new state now:

- The definition is re-evaluable offline. `evaluateFeed` has no dependence on a request object, a session, the clock, or process-global state other than the settle window the active driver reports; its inputs are the definition, an access context, `now`, a cursor, a limit, and the database at call time, plus the search index for a keyword feed. A fan-out pins one `now` for all recipients of one run, which also pins one upper bound (`now` minus the settle window) for every recipient's keyword evaluation.
- The reader is explicit. Fan-out evaluates once per recipient with that recipient's server-built access context, so each recipient is authorized for `READ` before any delivery is created, as RFC-0026 §6 requires of notification selection. Outbound delivery cannot be recalled, so a notification must never be derived from an evaluation run under a different identity. For a keyword feed the driver also receives the authorization filter of that recipient, never a shared or administrator one.
- "New since X" is decidable through `since`. For a keyword feed this holds for pages indexed within the settle window: no `newestCursor` lies past the upper bound, so a page indexed late but within the window is still announced when it settles, and a page whose index write failed or lagged past the window is not announced (§5.7). A notification stage that needs a stronger guarantee for keyword feeds widens the settle window rather than changing the contract.
- A keyword feed whose driver cannot serve the time-sorted mode evaluates as `degraded` with no items, and a fan-out must treat that as "nothing to announce", never as "everything is new".

Per-user last-seen state is not stored by this RFC. Adding it later is a new collection keyed by (feed, user); no column is reserved here.

### §5.6 Cost

The evaluator relies on an index `{ updatedAt: -1, _id: -1 }` on Page, declared in the Page schema (no migration needed beyond the index build at boot). The path conditions are anchored regular expressions, and depth and `exclude` conditions are regular expressions that scan; this is acceptable for the target deployment of a few to a few hundred users and wikis of thousands of pages, and no per-feed index or cache is added. The MongoDB planner may pick another index for a given reader predicate; that is also acceptable. Measuring a realistic corpus is part of Phase 1.

A keyword feed costs at most five driver calls per request (the scan bound, §5.7), each of at most 200 hits, plus one by-id `find` on Page per call. On Elasticsearch and OpenSearch each call is one sorted, filtered query that reads no score. On Mongo each call walks at most `CANDIDATE_CAP` pages (5000, `packages/plugin-search-mongo/src/driver.ts:49`) through the same `{ updatedAt: -1, _id: -1 }` index and regex-matches their current revisions in batches, so a rare keyword on a large wiki costs up to five such walks per request before it returns a short page; measuring that on the largest known wiki is part of the keyword phase.

### §5.7 Keyword evaluation

When a definition has `text`, the driver supplies a time-ordered candidate stream and the api applies the rest of the definition to it.

Upper bound. The evaluator computes `upperBound = now − settle`, where `settle` is the settle window the active driver reports in its capabilities (`indexLagMs`, §12.2). It is not an operator setting and adds no environment variable: the driver knows how long its own writes take to become visible. The Elasticsearch and OpenSearch drivers report 10 seconds, a fixed constant in each driver; the Mongo driver, which queries the Page collection directly and has no index (`packages/plugin-search-mongo/src/driver.ts:105-112`), reports 0. Only pages with `updatedAt ≤ upperBound` are candidates, and pages with no `updatedAt` are never candidates. Index writes happen after the save and are fire-and-forget: `indexPageInSearch` logs and swallows every error (`packages/api/src/util/page-search-index.ts:52`, `:114-116`). The window gives a write time to land before any cursor moves past its page.

Driver call. Each call is `SearchDriver.query` in time-sort mode (§12.2) with:

- `q`: the trimmed `text.query`.
- The RFC-0026 backend-neutral authorization filter computed for the reader of this request.
- A path hint, when the definition's `match` path conditions yield one, as a superset of what they can match. The drivers' `pathPrefix` excludes the page at the prefix itself (`^prefix/`, `packages/plugin-search-mongo/src/query-builder.ts:127-130`; `prefix/*`, `packages/plugin-search-elasticsearch/src/query-builder.ts:120-127`, and the same in OpenSearch at `query-builder.ts:127-134`), while a feed `prefix` or `glob` includes it (§4.2). For each value of each `match` `path` condition the api therefore takes the literal segments before the first `*`, drops the last of them when no `*` follows (so `/team` yields `/` and `/user/*/memo` yields `/user`), and passes the longest segment prefix common to all values. When that is `/`, or when no `match` `path` condition exists, no hint is passed. Page types are not passed: the Mongo driver honors only the first requested type (`packages/plugin-search-mongo/src/driver.ts:125`), and the api applies `type` itself.
- `sort: 'updatedAtDesc'`, `updatedAtMax: upperBound`, `limit` of 200, and `after` set to the position the stream has reached (the request's `cursor`, or the previous call's continuation).

Filtering. For each batch of hits, the api runs one `find` on Page with `_id` in the hit ids and the whole §5.1 filter (reader predicate, lifecycle, every metadata condition and negated `exclude`, and the `cursor` and `since` bounds), and additionally requires the Page's `updatedAt` to equal the position the driver reported for that hit. Rows are kept in hit order. A hit whose Page `updatedAt` differs from the driver's position belongs to a stale index entry: the page was saved again and is either still settling (its new position is above the upper bound and it appears there once indexed) or its index write failed. It is dropped, never shown at a position it does not hold. The api stops reading the stream when the page is full, when a hit's position is at or below `since`, or when the driver returns no continuation.

Why the result is exact. The driver lists, in `(updatedAt desc, id desc)` order, every page at or below the upper bound that matches the keyword and passes the authorization filter. Removing elements from an ordered sequence neither reorders the rest nor needs any element it removed, so the kept rows are exactly the pages that match the keyword in the index and satisfy every other condition, in `(updatedAt, _id)` order, the same order a metadata-only feed uses (§5.3). Page ids compare as 24-character lowercase hexadecimal strings in the driver, which is the same order as ObjectId comparison in MongoDB.

Scan bound. One request makes at most five driver calls. When the bound is reached before `limit` rows are kept, the response carries the rows it has, possibly none, and a `nextCursor` at the position the stream has reached: the last driver call's continuation, which is the position of its last hit or, for a driver that stopped at its own scan bound, of the last page it examined. This is a normal short page, not `degraded`. Because the driver applies the authorization filter before it orders, pages, and examines, pages the reader cannot read do not consume the scan bound. Every position the api puts in a cursor belongs to a page that passes the reader predicate, checked by id before the cursor is emitted. The reached position can fail that check when the index still holds an entry Page no longer supports: RFC-0026 §6 writes narrowing access to the index before it becomes visible, but index removals swallow errors like index writes (`removePageFromSearch`, `packages/api/src/util/page-search-index.ts:119-129`), so a deleted page's entry can remain. The api then steps back to the latest hit of this request that passes. Every kept row passes, so that position is never older than the last returned item: no item is returned twice, and the hits after it are examined again by the next request. Only when no reached position passes does it fail the request with `503` rather than emit a position of a page the reader cannot read; an administrator recovers by rebuilding the index.

Cursors. The cursor format of §5.3 is unchanged, and `cursor` and `since` mean what §5.4 says, with these additions:

- `nextCursor` is present when the driver returned a continuation or the scan bound stopped the request, and absent once the stream is exhausted or reaches `since`.
- `newestCursor`, on a request without `cursor`, is the first item's position. When such a request keeps no rows but stops at the scan bound, `newestCursor` is the upper-bound position `(upperBound, ffffffffffffffffffffffff)`, which names no page. Every page above the last reached position and at or below the upper bound has been scanned and found not to match, and the caller follows `nextCursor` for the rest, so a poller's rule in §5.4 (follow `nextCursor` with the same `since`, then store `newestCursor`) still loses nothing.
- No `newestCursor` lies past the upper bound, so a page that is saved but not yet indexed when the cursor is issued is still newer than the stored `since` when it settles.
- A keyword feed never issues an undated position. An undated `cursor` sent to it is past every candidate and yields an empty page with no `nextCursor`; an undated `since` admits every candidate, as it would in a metadata-only feed, whose undated tail a keyword feed does not have.
- `POST /feeds/preview` returns `nextCursor` for a keyword definition that stopped at the scan bound, so an author can tell "no match within the scan bound" from "no match" and continue the preview with `cursor` (§8).

Index lag and failure. A page whose index write failed is missing from keyword feeds until the index is rebuilt, exactly as it is missing from search; this is accepted. A page that is indexed later than the settle window is missing from a poller that already moved past its position, the same window as the clock-skew case in §5.4. Indexing that runs behind by less than the window is invisible to the reader.

Driver without time sort. When the active driver does not report the time-sort capability (§12.2), or no driver is active, saving, updating, or previewing a definition with `text` is a `VALIDATION_ERROR` (§4.1), and evaluating an already saved one returns no items and `degraded` naming the `text` clause, so a reader is told the feed cannot be evaluated here rather than shown an empty list. A driver call that fails (an unreachable cluster) is a `503`, like a timed-out query, not `degraded`.

## §6 Data model

Collection `feeds` (one table in a relational port):

| Field | Notes |
| --- | --- |
| `_id` | Opaque id; the only identifier exposed. |
| `ownerId` | Reference to User. |
| `name` | 1-100 characters, free text on one line with no control characters (§4.1), unique per owner is not required. |
| `description` | Optional, at most 500 characters, on one line with no control characters (§4.1). |
| `visibility` | `private` or `workspace`. |
| `definition` | JSON; user references stored as user ids and role references as role ids (§4.2, §4.3). Its `schemaVersion` is the only copy of the grammar version; the row has no separate version column. |
| `createdAt`, `updatedAt` | Timestamps; `updatedAt` is the feed's own, not a page's. |

Indexes: `{ ownerId: 1, updatedAt: -1 }` and `{ visibility: 1, updatedAt: -1 }`. A user may own at most 50 feeds; the 51st create returns a validation error. The model follows the bookmark model's factory shape (`packages/api/src/models/bookmark.ts:38-52`) and is registered in `models/index.ts`. A new collection needs no data migration.

The definition column holds ids because the wire form and the stored form differ by exactly the name-to-id resolution of users and roles; a relational port keeps the JSON column and the same resolution. Concurrent edits to one feed are last-writer-wins: a feed is edited by its owner, one person at a time, and a lost edit is recoverable by editing again.

## §7 Ownership, sharing, and lifecycle

### §7.1 Visibility and sharing

- `private`: readable and usable only by the owner.
- `workspace`: readable and usable by every authenticated, active user, each evaluated under their own permissions. Any active user may create a workspace feed. Only the owner updates it; the owner or an administrator deletes it.
- An administrator may delete any workspace feed through one admin route (§8). This is the remedy for an abusive name, description, or definition and for a feed whose owner is suspended or deleted. Moderation is browser-only: the admin route accepts only a web session (§8), so the remedy is the delete control in the web feed view and list (§11), and no CLI command or MCP tool reaches it. An administrator cannot edit another person's feed and cannot see or delete a private one; to the admin route a private feed is the same `404` as a missing one.
- Changing visibility is an ordinary update by the owner. Moving a feed to `private` makes it a `404` for everyone else at once.
- Role-targeted sharing is a later addition and would extend `visibility` with a roles variant; the field is a closed enum today and carries no stub.

### §7.2 What a shared definition discloses

The definition is a set of strings and ids: path patterns, usernames, role names, time windows, and a keyword. It contains no page content and is not validated against the author's access, so a path pattern in a shared feed can name a place the reader cannot read. That is accepted: a path string is not a page, and the feed returns nothing from that place to a reader who cannot read it. A keyword is likewise author text; it reveals what the author searched for, not what any page contains. Role entries the reader cannot see are redacted as described in §4.3. A feed's name and description are likewise author text and are visible to everyone the feed is shared with.

The path hiding of RFC-0026 §6 covers pages and their paths; it does not extend to the strings in a workspace feed's definition. A path value such as `/projects/acquisition-x` in a shared feed is shown verbatim to every active user, including users for whom every page below it is hidden, and so is a keyword. This is a deliberate trade-off, so the author is told at every place a shared definition is written rather than left to infer it:

- `POST /feeds` and `PATCH /feeds/{id}` return a `notice` string in the response whenever the stored feed has `visibility: workspace` after the request, whether the request created it, changed its visibility, or edited a feed that was already shared. The notice says that the feed's name, its description, and every string in its definition (path values, the keyword, and the usernames it names) are visible to every active user, whatever pages those users can read. It is server text, so the MCP layer passes it outside the untrusted fence (§10.1).
- The `GET /feeds/schema` description of `visibility` and the MCP tool descriptions of `crowi_create_feed` and `crowi_update_feed` state the same thing.
- The CLI prints the notice after `crowi feed create` and `crowi feed edit` (§10.2), and the web builder shows it next to the visibility choice when `workspace` is selected (§11).

### §7.3 `viewer` semantics

`viewer: true` is resolved per reader. A shared feed "pages I created" therefore shows each reader their own pages. This is documented in the schema description and in the tool text, because an author who shares such a feed may expect their own list.

### §7.4 Owner lifecycle

Deleting a feed is by id and immediate. Feeds are not cascaded on account changes, because no account flow in the product removes an activated user: the admin delete route physically removes only never-activated (`INVITED`) users, who own no feeds (`packages/api/src/hono/handlers/admin/users.ts:412-419`), and the logical delete that tombstones an account (`statusDelete`, `packages/api/src/models/user.ts:572`) has no production caller. The rules below therefore hold without a hook:

- A private feed whose owner is suspended or tombstoned is inert. Nobody else can reach it, and the owner cannot sign in. It costs one row and is never evaluated.
- A workspace feed whose owner is suspended or tombstoned keeps evaluating for every reader and shows the owner as their current username or as a deleted user. Nobody can edit it; an administrator can delete it (§7.1).
- If a logical-delete flow is later wired up, it deletes the owner's private feeds from the one place that sets the tombstone (`statusDelete`), and leaves workspace feeds to the rule above.

## §8 API surface

All routes install `createJwtAuth(crowi)` themselves, as `/search` does (`packages/api/src/hono/handlers/search.ts:91`), apply scopes with `applyScope` before the route is registered with `.openapi()` (`require-scope.ts:54`), and enforce ownership and visibility in the handler. Dispatch from MCP forwards the caller's bearer and re-runs all of this; the MCP layer holds no authorization of its own. `applyScope` takes one scope, so a route needing two applies it twice (the middlewares compose as AND).

| Route | Scope | Notes |
| --- | --- | --- |
| `GET /feeds` | `feeds:read` | The caller's feeds and workspace feeds (`scope=mine\|shared\|all`), newest-updated first, paged with `limit` (1-100) and `cursor`. Each entry is a summary (id, owner, name, description, visibility, `updatedAt`) without the definition, so the list stays small however many workspace feeds exist. |
| `POST /feeds` | `feeds:write` | Validates the definition, resolves usernames and roles, enforces the 50-feed cap. Returns the stored feed, plus the disclosure `notice` when it is `workspace` (§7.2). |
| `GET /feeds/schema` | `feeds:read` | Fields, operators, caps (§4.1), the sort, the `within` units, the meaning of `createdAt` (§4.2), whether `text` is available on this server and, when it is not, why (no time-sorted search driver, §12.2), and the roles visible to the caller (id and name). Machine-readable and also a short prose description; the description of `visibility` states the disclosure of §7.2. Registered before `/feeds/{id}`. |
| `POST /feeds/preview` | `feeds:read`, `pages:read` | Body: a definition, a limit, and an optional `cursor`. Evaluates for the caller, persists nothing, returns the items, `nextCursor`, and `degraded` as `items` does, so a keyword preview that stopped at the scan bound says so (§5.7). Rate limited per user because it accepts an arbitrary definition. |
| `GET /feeds/{id}` | `feeds:read` | One feed with its definition (redacted per §4.3), `404` if not visible. |
| `PATCH /feeds/{id}` | `feeds:write` | Owner only. Top-level fields given in the body replace the stored ones; a given `definition` replaces the whole definition (a definition is small enough that structural patching adds more failure modes than it removes). Returns the stored feed, plus the disclosure `notice` when it is `workspace` after the update (§7.2). |
| `DELETE /feeds/{id}` | `feeds:write` | Owner only. |
| `DELETE /admin/feeds/{id}` | administrator | Under `createJwtAdminRequired(crowi)` like the other admin routes, which admits only a web session of an administrator: any other credential (a PAT, an OAuth access token, which the CLI and MCP clients use) gets `403 ADMIN_REQUIRED` before the handler runs, so before any feed lookup (`packages/api/src/hono/middleware/admin.ts:38-48`). Deletes a workspace feed; a private or unknown id is `404`. Reached only from the web (§11); not exposed as an MCP tool or a CLI command. |
| `GET /feeds/{id}/items` | `feeds:read`, `pages:read` | `limit`, `cursor`, `since`. Items are `PageListRow` rows; no body is returned. |

Errors reuse the contract schemas: `VALIDATION_ERROR` naming the field path and the allowed values (`packages/api-contract/src/schemas/common.ts:73`), `NOT_FOUND` (`:92`), and `SERVICE_UNAVAILABLE` for a timed-out evaluation or a failed search driver call of a keyword feed (`:125`). A `text` condition that the active driver cannot serve is a `VALIDATION_ERROR` on create, update, and preview, and `degraded` on items (§5.7). The following all return an identical `404` body with no distinguishing detail: an unknown id, a malformed id, a deleted feed, another user's private feed, and a caller who may not see the feed. A non-owner update or delete of a workspace feed they can see returns `403` (the feed's existence is already visible to them). Item routes never reveal whether any page was excluded by permission.

The PATCH verb has a precedent in the contract (`packages/api-contract/src/contracts/me.ts:87`). The MCP descriptor type does not list PATCH today (`server.ts:95`), so the descriptor's `method` union and dispatch gain it (dispatch forwards the method string, `packages/api/src/mcp/dispatch.ts:117-122`).

A new contract namespace `feed` joins the chain in `packages/api-contract/src/client.ts`, and `pnpm check:openapi` regenerates the committed OpenAPI artifacts.

## §9 Scopes and credentials

Two scopes are added to the catalog (`packages/api-contract/src/schemas/oauth.ts:20`): `feeds:read` and `feeds:write`. A feed definition is persisted shared state, so a token that may only write pages should not silently edit it. `scopeSatisfies` (`oauth.ts:110`) already gives the right implications: `feeds:write` implies `feeds:read`, umbrella `read` implies `feeds:read`, umbrella `write` implies `feeds:write`. Existing tokens with umbrella scopes therefore gain feed access when the feature ships. Tokens holding only `pages:*` do not.

Reading items, or previewing, evaluates pages, so those routes also need `pages:read`. Scope is an intersection with page permission and never widens it: a token never sees a page its user cannot read.

Surfaces that must carry the new scopes:

- The scope catalog and `ISSUABLE_SCOPES` in `packages/api-contract/src/schemas/oauth.ts` (both are issuable; `admin:*` stays reserved).
- The web token UI: the scope list and labels in `packages/web/src/lib/access-token-scopes.ts` and the access-token and OAuth-session screens, including the display of umbrella implication that file computes.
- The OAuth consent screen label text in English and Japanese.
- The seeded first-party OAuth clients. `crowi-cli` and `crowi-ios` are inserted with `allowedScopes` set to the issuable catalog only on first boot (`$setOnInsert`, `packages/api/src/util/oauth-client-seed.ts:49-64`), and authorization rejects any requested scope outside the client's stored list (`validateClientAndScopes`, `packages/api/src/hono/handlers/oauth.ts:170-182`). An upgraded installation's rows therefore lack the new scopes, and a CLI login that asks for a feed scope would fail with `invalid_scope`. The seed step gains a second, additive update that `$addToSet`s `feeds:read` and `feeds:write` into the seeded clients' `allowedScopes` (one update cannot both `$setOnInsert` and `$addToSet` the same field). It removes nothing. For operators: because it runs on every boot, feed scopes removed by hand from a seeded first-party client's row come back at the next start.
- The CLI default login scope stays `'pages:read pages:write'` (`DEFAULT_SCOPE`, `packages/cli/src/lib/oauth.ts:32`). `validateClientAndScopes` rejects the whole request when any requested scope is outside the client's allowed list (`packages/api/src/hono/handlers/oauth.ts:170-182`), so adding the feed scopes to the default would break `crowi login` for every user of a newer CLI against a server without feeds, including users who never touch feeds. Feed scopes are acquired on demand instead: when a `crowi feed` command gets a scope error, `rethrowScopeHint` (`packages/cli/src/commands/_shared.ts:14`) prints the `crowi login --scope` command to run. `--scope` replaces the default rather than adding to it (`packages/cli/src/commands/login.ts:140`), and reading items also needs `pages:read`, so the hint names the full set `"pages:read pages:write feeds:read feeds:write"`.
- RFC-0022 (Draft): external MCP connectors negotiate only `pages:read` (read-only) or `pages:read pages:write` (read/write), and scopes outside that set are dropped silently, so without a change feed tools are unreachable from OAuth connectors. The amendment is one rule: the read-only choice becomes `pages:read feeds:read` and the read/write choice becomes `pages:read pages:write feeds:read feeds:write`, everywhere RFC-0022 names those sets. PAT-based MCP clients are unaffected. The same change edits these RFC-0022 locations: §0 (the administrator scope cap), §2.1 (initial read-only or read/write consent), §4.2 (the PRM `scopes_supported` example and the sentence defining it), §4.3 (the challenge `scope` example and the read-only challenge), §8.1 (the tool-to-scope table gains the feed tools, and "No new scopes … are introduced" now names the two feed scopes), §8.2 (the permitted external set and the initial choice), §8.4 (the read-only cap masks `pages:write` and `feeds:write`), §10.1 (the maximum external scope setting), §10.4 (read-only and read/write consent), §13.5 (the scope-negotiation tests), §15.4 (the consent phase), and §16.1 decision 9.

Feed routes accept the same header token kinds as other authenticated routes (PAT, access, OAuth access) and are never cookie-eligible, because `createJwtAuth` accepts only these header token kinds (`packages/api/src/hono/middleware/auth.ts:93`). The admin delete route is the exception: it takes only the access token of a web session (§8).

## §10 MCP tools and CLI

### §10.1 MCP tools

Tools live in `packages/api/src/mcp/tools/feed.ts`, appended to the list at `server.ts:159`. Names follow `crowi_<verb>_<noun>`. Each is a descriptor over one route.

| Tool | Route | Purpose |
| --- | --- | --- |
| `crowi_describe_feed_schema` | `GET /feeds/schema` | Learn the grammar, caps, and visible roles before authoring. |
| `crowi_preview_feed` | `POST /feeds/preview` | Try a definition and see the first items; nothing is saved. |
| `crowi_create_feed` | `POST /feeds` | Save a feed. |
| `crowi_update_feed` | `PATCH /feeds/{id}` | Change name, description, visibility, or definition. |
| `crowi_delete_feed` | `DELETE /feeds/{id}` | Delete an owned feed. |
| `crowi_list_feeds` | `GET /feeds` | Find a feed by name; returns summaries, paged. |
| `crowi_get_feed` | `GET /feeds/{id}` | Read one definition. |
| `crowi_read_feed` | `GET /feeds/{id}/items` | Read items; supports `cursor` and `since`. |

Every string a feed's author wrote is fenced with `wrapUntrusted` under one nonce per response and the result is marked `trust: 'untrusted'`, whoever the caller is: the feed's name, description, and every string value in its definition, namely path values (up to 50 per condition and 512 characters each, §4.1), the `text` keyword (up to 200 characters), and the rendered usernames. The rule has no owner branch, for the same reason a page body is fenced whoever wrote it (`okResultWithBody`, `packages/api/src/mcp/result.ts:92-95`, used by the page read tools, `packages/api/src/mcp/tools/page.ts:133`): an owner's feed may hold text pasted from elsewhere, and a model cannot tell an owned string from a shared one. It also covers the create and update responses, which echo the caller's own strings. Page paths and titles in items are fenced the same way. `crowi_get_feed`, `crowi_create_feed`, and `crowi_update_feed` fence the serialized definition as one block; `crowi_list_feeds` returns no definitions and fences each name and description. The disclosure `notice` of §7.2 and other server-generated text stay outside the fence, as `mapSearchResult` keeps its server-generated scaffolding outside while fencing snippets (`packages/api/src/mcp/tools/search.ts:14-38`). Names, descriptions, path literals, and keywords are author text and are a prompt-injection channel in the same way page text is.

The descriptions of `crowi_create_feed` and `crowi_update_feed` state that a `workspace` feed's name, description, and every string in its definition (path values, the keyword, and the usernames it names) are visible to every active user, whatever pages those users can read (§7.2).

`SERVER_INSTRUCTIONS` (`server.ts:42`) gains a paragraph: the workflow (describe, preview, then create), that `viewer: true` is resolved per reader, that a feed may carry one `text` keyword whose matching depends on the server's search driver (a literal substring on Mongo, analyzed words with phrase and exclusion syntax on Elasticsearch and OpenSearch, §4.2) and whose results are listed newest-updated first and never ranked by relevance, that `crowi_describe_feed_schema` says whether keywords are available on this server, the daily-report pattern, that a `createdAt` condition uses the time the draft was opened rather than the publish time (§4.2), how to poll with `since` and `nextCursor` (§5.4), that a keyword feed can return a short or empty page with a `nextCursor` and that recently edited pages appear in it only after the settle window (§5.7), and that a result with `degraded` was not fully evaluated for this reader.

### §10.2 CLI

`packages/cli/src/commands/feed.ts`, registered in `cli.ts`:

- `crowi feed list`, `show <id>`, `read <id> [--since <cursor>] [--cursor <cursor>] [--limit n]`, `preview`, `create`, `edit <id>`, `delete <id>`, and `schema`.
- A definition comes from `--file <path>` or `--stdin` as JSON, or from flags for the common cases: `--path-glob`, `--path-prefix`, `--author`, `--last-updater`, `--within`, `--text`. Flags build the same definition object.
- The CLI validates the definition, name, and description with the contract schemas before the round trip, as `search.ts` does, including the control-character rule (§4.1), and prints the server's field-naming validation errors verbatim. `create` and `edit` print the response's disclosure `notice` when there is one (§7.2).
- There is no administrator command: the admin delete route accepts only a web session (§8), and `crowi feed delete` deletes only the caller's own feeds.
- `read` supports `--format human|table|template|json` and `--cursor`, and prints `nextCursor` and (on a first page) `newestCursor`, so scripts can poll with `--since` as §5.4 describes. A `404` on `/feeds/schema` against an older server degrades to a hint that the server has no feed support (RFC-0012 degrade-on-404).
- A scope error is mapped to the full-set `crowi login --scope` command (§9); the default login scope does not include the feed scopes. `rethrowScopeHint` treats every `403` as a scope error (`packages/cli/src/commands/_shared.ts:15`), but a feed route also answers `403` to a non-owner update or delete (§8), so feed commands give the hint only for the `INSUFFICIENT_SCOPE` code and report the owner-only `403` as such.

### §10.3 Worked example

The goal: "show me everyone's daily reports from the last two weeks, newest first". Daily reports take two shapes in Crowi today: the web create dialog's dated-memo shortcut makes the day page itself, `/user/<name>/memo/YYYY/MM/DD` (`packages/web/src/components/create-page/create-page-dialog.tsx:124`), and the MCP server instructions place titled reports under it, `/user/<name>/memo/YYYY/MM/DD/<title>` (`packages/api/src/mcp/server.ts:54`). An AI (or a person using the CLI) works in four steps.

1. Describe. `crowi_describe_feed_schema` returns the condition types, caps, and the roles visible to the caller. Nothing is saved.
2. Preview a definition:

```json
{
  "schemaVersion": 1,
  "match": [
    { "field": "path", "op": "glob", "values": ["/user/*/memo"] },
    { "field": "depth", "min": 6 },
    { "field": "updatedAt", "after": { "within": "14d" } }
  ],
  "exclude": [
    { "field": "author", "viewer": true }
  ],
  "sort": { "by": "updatedAt", "dir": "desc" }
}
```

`crowi_preview_feed` evaluates it as the caller and returns the first items. The path pattern selects every user's `memo` subtree; `depth` `min: 6` keeps the day page (depth 6) and titled reports below it (depth 7) and drops the `memo`, year, and month folder pages (depths 3 to 5); the `exclude` drops the caller's own reports. A team that only writes titled reports would use `min: 7`. If a value were wrong (for example `within: "2 weeks"`), the response is a `VALIDATION_ERROR` naming `match[2].after.within` and the allowed form (`<n>h`, `<n>d`, or `<n>w`), so the author can correct it without guessing.
3. Save. `crowi_create_feed` with `name: "Team daily reports"`, `visibility: "workspace"`, and that definition. Because the feed is `workspace`, the response carries the disclosure `notice` (§7.2): the name and the path value `/user/*/memo` are visible to every active user. Every teammate who opens the feed sees the reports of those whose pages they may read; someone who cannot read another team's `memo` pages sees none of them.
4. Read and poll. `crowi_read_feed` returns the newest page of items and a `newestCursor`. A later call with `since` set to that cursor returns only items that were created, published, or edited after it; when that call also returns `nextCursor`, the reader follows it with the same `since` before storing the new `newestCursor` (§5.4). `crowi feed read <id> --since <cursor> --format json` is the scripted form of the same call.

To narrow the feed later, the author calls `crowi_update_feed` with the whole new `definition`; nothing else about the feed changes. For example, adding `{ "field": "text", "query": "release" }` to `match` keeps only the reports that the server's search driver matches for "release", still newest first.

## §11 Web

The web pages are `/_feeds` (the list and the builder) and `/_feeds/{id}` (a feed view that reuses the page-list components, `components/page-list/`), under `packages/web/src/app/(auth)/%5Ffeeds/`, plus a sidebar link. Like `/_search` and `/_notifications`, they sit in the `/_` namespace, which wiki pages can never use (`Page.isCreatableName` rejects `/^\/_.*/`, `packages/api/src/models/page.ts:1241`) and which the sidebar already treats as non-wiki (`packages/web/src/components/page-sidebar/sidebar-body.tsx:15`). A top-level `/feeds` route would instead shadow existing wiki pages at `/feeds` and `/feeds/<x>`, because `feeds` is not a reserved name (`RESERVED_TOP_LEVEL_NAMES`, `packages/api-contract/src/util/page-path.ts:14`). No reserved top-level name is added. Data access follows the existing convention: `lib/use-feeds.ts` with a `feedKeys = { all, detail(id) }` factory, mutations invalidating on success.

All text that originates from a person (feed name and description, keyword, page paths and titles) is rendered as text through React, never as HTML. The web has no general sanitizer for rendered HTML (`dangerouslySetInnerHTML` appears only in the root layout and the search snippet component, which uses `packages/web/src/lib/sanitise-snippet.ts`), and a feed renders no body, so nothing in this feature needs one.

The version-1 builder may be small: a JSON editor with the schema description, or a form over the seven condition types. Because feeds are mostly authored by AI and read in the UI, the builder's shape is decided in the web phase (Phase 3). Whatever its shape, the builder gets a keyword field in the keyword phase (§14); when `GET /feeds/schema` reports keywords unavailable, the field is disabled with that reason. A feed view whose response carries `degraded` for its `text` clause says that this server cannot evaluate the keyword, and a short page with `nextCursor` shows the usual "load more" control rather than an end-of-list marker. When `workspace` is selected, the builder shows the disclosure text of §7.2 next to the visibility choice.

Moderation is browser-only. For a viewer who is an administrator, the feed view and the list show a delete control on every workspace feed the viewer does not own; it calls `DELETE /admin/feeds/{id}` (§8), which accepts only a web session, so the web is the one surface from which an administrator can remove another person's feed. The control is not rendered for other viewers, and a viewer's own feeds keep the ordinary owner delete (`DELETE /feeds/{id}`).

## §12 Security analysis

### §12.1 Threats and controls

| Concern | Control |
| --- | --- |
| A reader sees an item for a page they cannot read | One predicate inside the single query of a metadata-only feed (§5.2); for a keyword feed, the reader's authorization filter inside the driver query and the reader predicate on every candidate in Page (§5.7); matrix invariants in §14; shared feeds evaluate under the reader. |
| Existence leaks (feed ids, hidden pages, totals) | Identical `404` for unknown, deleted, and not-visible feeds; no totals; `limit` applies after permission; denied and missing pages are not distinguishable in items, cursors, or counts. In a keyword feed hidden pages consume no scan bound, every cursor position belongs to a page the reader may read, and the upper-bound position names no page (§5.7). This covers pages; the strings of a workspace feed's definition are not hidden (§7.2). |
| IDOR on `/feeds/{id}` | Visibility and ownership are enforced in the handler for every route. MCP and CLI inherit this because they call the route. |
| Administrator bypass | None. Administrators evaluate under their own grants (RFC-0026 OQ-3). |
| Token scope | `feeds:write` for mutation; items and preview also need `pages:read`; scopes never widen permission. A `feeds:write`-less token cannot create, update, or delete. |
| MCP identity | The caller is the token's user, never an administrator; the route re-authorizes. |
| Untrusted text | Fenced in MCP (§10.1); escaped in the web (§11). A feed's name, description, and definition strings, including the `text` keyword, are treated like page text and fenced for every caller, the owner included. |
| Account probing | Username resolution admits only `ACTIVE` and `SUSPENDED` users and returns one error for every other case (§4.2). |
| ReDoS and over-match | Closed grammar; user input never reaches a regular expression except as an escaped literal; every repeated group starts with a `/` its body cannot match, so matching is linear (§4.2); bounded segments, values, and conditions. A literal containing `.` or `(` is inert; a `*` anywhere other than a whole `glob` segment is rejected. The keyword reaches a regular expression only in the Mongo driver, which escapes every metacharacter (`packages/plugin-search-mongo/src/query-builder.ts:63-76`). |
| Resource exhaustion | Caps in §4.1 (including 16 KiB per definition and 200 characters per keyword) and §6, `maxTimeMS`, a bounded page size, a paged feed list without definitions (§8), and a per-user rate limit on preview. A keyword feed is bounded by the scan bound (five driver calls per request) and the Mongo driver's per-call walk bound (§5.6, §5.7). The saved-feed items route has no rate limit, like `/search`. |
| Index disagreement | The settle window keeps cursors below pages that are not yet indexed; a stale index entry is dropped rather than shown at a wrong position; a page whose index write failed is missing until the index is rebuilt, as in search (§5.7). |
| Abusive shared feeds | An administrator deletes any workspace feed (§7.1) from the delete control in the web (§11), through the admin route that accepts only a web session (§8); nobody but the owner edits one. |
| Cursor tampering | A cursor is a position, validated and never a query (§5.3). |
| Role membership inference | Only roles the caller can see are referenceable; the redaction and `degraded` rules in §4.3 prevent both inference and a silently wrong result. |
| Shared-definition disclosure | Accepted and made explicit (§7.2): paths, usernames, names, and keywords are not page content, and RFC-0026's path hiding does not extend to the strings of a workspace feed's definition. The author is told: create and update of a `workspace` feed return a disclosure `notice`, and the `GET /feeds/schema` description, the MCP `crowi_create_feed` and `crowi_update_feed` descriptions, the CLI, and the web builder state that every string of a shared definition is visible to every active user. |
| Terminal escape injection through `crowi feed list` and `crowi feed show` | `name`, `description`, every path value, and `text.query` reject C0 and C1 control characters and U+007F, newlines and tabs included, through one refinement in the shared contract schema, so the API, MCP, and the CLI enforce it alike (§4.1). A stored feed therefore carries no escape sequence that another user's terminal would interpret. |

### §12.2 How the keyword condition works

A keyword needs the search plugin, and every driver is able to answer it: the Mongo driver is always loaded (§1), and Elasticsearch and OpenSearch can sort a filtered match by a date field and page through it. Today's contract cannot express that: `SearchQuery` has no sort option and no cursor, and `query()` returns hits in relevance order in pages of at most 200 (`packages/plugin-api/src/registries/search.ts:86-107`, `:177`). Taking the first relevant hits and re-sorting them newest first would silently drop matches for any broad word, a wrong result the reader cannot detect. The metadata conditions (author role, depth, last updater) are not in the index (§1), so the keyword must also combine with them exactly. The design below gives the driver an exact time order and leaves every other condition to Page (§5.7).

Plugin contract. `packages/plugin-api/src/registries/search.ts` gains optional fields only:

```ts
interface SearchPosition {
  updatedAt: string;   // ISO-8601 instant, millisecond precision
  id: string;          // page id, 24-character lowercase hexadecimal
}

interface SearchQuery {
  // existing fields unchanged
  sort?: 'relevance' | 'updatedAtDesc';   // default 'relevance'
  after?: SearchPosition;   // updatedAtDesc only: continue strictly after this position
  updatedAtMax?: string;    // updatedAtDesc only: inclusive upper bound on updatedAt
}

interface SearchHit {
  // existing fields unchanged
  updatedAt?: string;       // set in updatedAtDesc mode: the hit's position
}

interface SearchHits {
  // existing fields unchanged
  next?: SearchPosition;    // updatedAtDesc mode: where to continue; absent when the matches are exhausted
}

interface SearchDriverCapabilities {
  timeSort?: boolean;
  /** How long after `index()` returns a write may still be invisible to `query()`. Defaults to 0 when omitted. */
  indexLagMs?: number;
}

interface SearchDriver {
  // existing members unchanged
  capabilities?(): Promise<SearchDriverCapabilities>;
}
```

A caller that omits `sort` gets today's behavior from every driver, and a driver that omits `capabilities` (every third-party driver written against the current contract) is treated as not supporting the time sort, so the api never sends it `updatedAtDesc`. `capabilities()` is a method rather than a constant because the answer can depend on the live index (below); the api asks it when it saves, previews, or evaluates a keyword definition, and may cache the answer briefly.

A driver that reports `timeSort: true` promises, for a query with `sort: 'updatedAtDesc'`:

- Hits are the pages matching `q` under the given filters (`pathPrefix`, the authorization filter), restricted to pages with an `updatedAt` at or below `updatedAtMax` and strictly after `after`, in `(updatedAt desc, id desc)` order, with `updatedAt` set on each hit. Pages with no `updatedAt` are never returned.
- At most `limit` hits per call. `next` is present whenever the driver stopped before exhausting the matches, either because it returned `limit` hits (then `next` is the last hit's position) or because it reached its own scan bound (then `next` is the position of the last page it examined, which may follow the last hit). A call may return fewer than `limit` hits, or none, together with `next`.
- `page` is ignored, `total` carries no meaning and the api ignores it, and the hits are not scored. A snippet may be returned; the api discards it, because a feed renders no body.
- A query with no positive term (for example only `-word` on Elasticsearch, or a blank string) returns no hits, never every page.

Elasticsearch and OpenSearch. In time-sort mode the query is the same bool filter `buildSearchBody` builds today, without `function_score` and highlighting, plus a `range` on `updated_at` (`lte` the upper bound) and `sort: [{ updated_at: 'desc' }, { page_id: 'desc' }]`, continued with `search_after` set from `after`. The mappings already index `updated_at` as a date (`packages/plugin-search-elasticsearch/src/mappings/default.json:80-83`, the same in `packages/plugin-search-opensearch/src/mappings/default.json`), but no indexed field can serve as the tiebreak: the source carries only path, body, username, grant data, counts, and two timestamps (`EsPageSource`, `packages/plugin-search-elasticsearch/src/driver.ts:598-609`), `path.raw` is a `text` field, and the design does not rely on sorting by the document `_id`, which recent engine versions discourage or disable. Both default mappings therefore gain `page_id` as a `keyword` field (sortable through doc values), and `docToEsSource` (`packages/plugin-search-elasticsearch/src/driver.ts:617`, OpenSearch `driver.ts:633`) writes `page_id: doc.id`; the rebuild path already routes through it (`pageStreamDocToEsSource`, `driver.ts:650-672`). An index built before the upgrade has no such field, so these drivers report `timeSort: true` only when the index behind the alias maps `page_id` as `keyword`; a field added to an old index by dynamic mapping does not qualify. A rebuild creates a fresh index from the bundled mapping and switches the alias to it (`rebuild()`, `driver.ts:277-313`), so one rebuild after the upgrade turns keyword feeds on.

Mongo. The Mongo driver has no index and reads live data. Today it caps the body pass at `CANDIDATE_CAP` (5000) candidate pages in no time order and merges path hits ahead of body hits (`packages/plugin-search-mongo/src/driver.ts:49`, `:142-190`). In time-sort mode it instead walks pages newest-updated first, in batches, under its visibility and path filter plus the authorization filter, the upper bound, and `after`, using the Page index `{ updatedAt: -1, _id: -1 }` (§5.6). For each batch it keeps the pages whose path matches the keyword or whose current revision's body matches it (artifact pages by path only, as today), in walk order. It stops when it has `limit` hits or has examined `CANDIDATE_CAP` pages in the call, and returns `next` as above. Its relevance mode is unchanged.

The authorization filter is the backend-neutral `SearchAuthorizationFilter` of RFC-0026 §6, already in `SearchQuery` (`search.ts:68`, `:106`), computed by `readSearchViewer` from the same reader as the Page filter. A keyword feed therefore never relies on a driver reproducing grant rules, and the drivers' filter is by construction the same authorization the api applies in Page.

Security. The keyword is author text like a path value: it is fenced for every MCP caller (§10.1), rendered as text in the web (§11), rejects control characters (§4.1), and reaches a regular expression only after escaping (§12.1). It cannot widen what a reader sees, because the authorization filter in the driver and the reader predicate in Page are both built from the reader of the request. Its cost is bounded by the 200-character cap, the scan bound, the Mongo walk bound, and `maxTimeMS` (§5.6, §5.7).

## §13 Alternatives considered

- **Store a feed as a saved `SearchQuery` and evaluate it wholly in the search driver.** Gives keywords and filters in one language. Rejected: the metadata conditions (author role, depth, last updater) are not in the index, so every metadata clause would become a plugin contract field, a projection in three drivers, a mapping change, and a reindex (§1), and every feed, keyword or not, would inherit index lag.
- **Hybrid: Mongo metadata plus a `text` clause through the searcher.** Chosen (§5.7, §12.2). Metadata-only definitions stay on the Page collection and never touch the driver; a keyword definition takes a time-ordered candidate stream from the driver and applies the rest of the definition in Page. Intersecting a relevance top-N with a newest-first order would not be exact, so the hybrid depends on the additive time-sorted, cursor-paged mode of the contract. The cost is a second evaluation path with its own scan bound and settle window, which §5.7 specifies.
- **Re-sort the driver's relevance results newest first.** No contract change, but it drops matches beyond the first relevant hits for any broad keyword, silently (§12.2). Rejected.
- **A uniform keyword syntax defined by Crowi and translated per driver.** Would make a keyword match the same pages on every driver, but it is a query language with its own parser and quoting, and the analyzers still differ. Rejected; the keyword is passed through and its driver dependence is documented (§4.2).
- **A text query language (JQL- or CQL-style).** A parser, a quoting problem, and a bigger injection surface; harder for an AI to patch and for the server to bound than a closed JSON grammar. Rejected.
- **Arbitrary nested boolean trees.** More expressive but harder to validate, patch, and explain in an error message; the use cases in §0 fit AND of conditions with OR inside a field plus an `exclude` list. Revisit with `schemaVersion` 2 if needed.
- **Materialized per-viewer feed tables or fan-out on write.** Precomputes results, but stores permission-dependent data that goes stale on every permission or path change, and is unnecessary at this scale.
- **A percolator-style engine that matches new pages against stored queries.** Right for notifications at large scale; the re-evaluable definition and `since` cursor keep that option open without building it now.
- **RSS or Atom URLs.** Need a per-user secret URL and a second credential type outside the existing scoped tokens. Out of scope.
- **Reusing `pages:read` / `pages:write` instead of new scopes.** Avoids a catalog change but lets any page-write token edit shared definitions and makes consent screens unable to distinguish the two. Rejected.

## §14 Phased plan and testable invariants

### Phase 1: contract, model, evaluator, API

- `FeedDefinition` and request/response schemas in `@crowi/api-contract`; the `Feed` model and indexes; the shared page-type helper and the exported viewable-user-status helper (§4.2); the Page index `{ updatedAt: -1, _id: -1 }`; `ReaderPredicate` bound to `readViewer` (§5.2); the compiler and evaluator; the shared control-character refinement (§4.1); the `/feeds` routes with the disclosure `notice` and the schema's visibility description (§7.2), and the admin delete route; `feeds:read` and `feeds:write` in the scope catalog together with every surface that lists scopes (§9: token UI, consent labels, seeded-client scope top-up); regenerated OpenAPI artifacts; measurement on a realistic page count.

### Phase 2: MCP, CLI, documentation

- MCP tools, the descriptor `PATCH` support, the `SERVER_INSTRUCTIONS` paragraph; `crowi feed` commands with the full-set scope hint (the default login scope is unchanged); the RFC-0022 permitted-scope amendment; documentation in English and Japanese (`guide/search`, `guide/mcp`, `guide/cli`, `reference/cli`, `reference/api`, a forward note in `guide/notifications`); the entry in `develop/rfcs.mdx`. The changesets of Phases 1 and 2 for `@crowi/api`, `@crowi/web`, and `@crowi/api-contract` are `patch`, because these three are the `fixed` group whose `minor` is reserved for the change that completes the roadmap feature (`.claude/skills/crowi-changesets/SKILL.md:31-34`). `@crowi/cli` is outside the `fixed` group and keeps plain semver, so the `crowi feed` command group, a backward-compatible new feature, makes its changeset `minor`.

### Phase 3: web

- List, view, builder, and sidebar link; the disclosure text next to the builder's visibility choice; the administrator-only delete control on workspace feeds the viewer does not own, calling `DELETE /admin/feeds/{id}`, which is the only moderation surface (§11). Its changeset is `patch`; the feature is completed by Phase 5.

### Phase 4: role condition

- Enable the `roles` condition and the role listing in the schema under the policy-model authority (§4.3), and run the matrix invariants against role-bound policies. `ReaderPredicate` is bound to `readViewer` from Phase 1, so this phase adds no authorization binding. Its changeset is `patch`.

### Phase 5: keyword

- Follows Phase 4. RFC-0026's search contract (its §6) is already in the plugin contract, and the driver's authorization filter (`readSearchViewer`) and the reader predicate (`readViewer`) come from the same service and reader, which the exactness and no-leak arguments of §5.7 rely on. Because Phase 5 is part of 2.5, the 2.5 tag waits for it.
- Plugin contract: the optional `SearchQuery`, `SearchHit`, and `SearchHits` fields and `capabilities()` (§12.2). Drivers: time-sort mode in the Mongo driver; `page_id` in both default mappings and in `docToEsSource`, time-sort mode, and the mapping-based capability check in the Elasticsearch and OpenSearch drivers.
- Api: the `text` condition in the contract schema (accepted only from this phase on), the capability check on create, update, and preview, the keyword evaluation path with the scan bound and the settle window taken from the driver's `indexLagMs` (§5.7), keyword availability in `GET /feeds/schema`; MCP schema text and the `SERVER_INSTRUCTIONS` paragraph (§10.1), the `--text` CLI flag, and the web builder's keyword field (§11); documentation in English and Japanese, including the operator procedure below.
- Operator procedure for the release, stated in the release notes and the search operations guide: an installation on Elasticsearch or OpenSearch runs the administrator's search index rebuild once after upgrading the search plugin. Until it does, keyword feeds are unavailable (create and preview fail with a validation error, saved keyword feeds are `degraded`), and search and metadata-only feeds work as before. RFC-0026 also rebuilds every search backend (its §14 migration step 4 and §18 Phase 2), and an operator whose upgrade includes both needs only one rebuild, run after the search plugins carrying `page_id` are installed. An installation on the Mongo driver does nothing.
- Changesets follow the `crowi-changesets` rules (`.claude/skills/crowi-changesets/SKILL.md:31-34`). `@crowi/plugin-api` gains optional fields only, which keeps the 2.x compatibility promise for every existing driver and caller, so it is `minor`; `@crowi/plugin-search-mongo`, `@crowi/plugin-search-elasticsearch`, and `@crowi/plugin-search-opensearch` each add a backward-compatible mode and are `minor`. `@crowi/cli` gains the `--text` flag, a backward-compatible addition, and is `minor`. These packages are outside the `fixed` group and keep plain semver. Phase 5 completes the feature, so its `@crowi/api` changeset is the one `minor` of the `fixed` group (2.5), and the named-minor list gains "2.5 = customized feeds" in the same change (`SKILL.md:32`).

Invariants that become acceptance criteria of the follow-up specs:

1. A reader never receives an item for a page the reader cannot `READ`, for private and shared feeds alike, tested with two users across the legacy grant matrix and, under the policy model, role-bound policies and link claims.
2. Hidden pages change no page size, cursor, or count; two readers of one shared feed can receive different items from the same definition. In a keyword feed hidden pages consume no scan bound and no cursor position belongs to a page the reader cannot read.
3. An unknown id, a malformed id, a deleted feed, and another user's private feed return byte-identical `404` bodies.
4. Evaluation under an administrator account returns the same items as under a non-administrator with the same grants.
5. `/user/*/memo` matches `/user/alice/memo/2026/12/05/standup` and `/user/alice/memo`, and does not match `/user/alice/notes/memo`; prefix `/team` matches `/team/` and `/team/x` and not `/teamwork`; each `depth` form in §4.2 holds for `/`, `/a`, `/a/`, and `/a/b`; regular-expression metacharacters in values are inert and a `*` outside a whole `glob` segment is rejected; an empty array, an `author` or `lastUpdater` with no selector, a time condition with neither bound, `depth` with only `min: 0`, an unknown key, and an over-cap definition are each rejected with an error naming the field; so are `text` in `exclude`, a second `text`, an empty or whitespace-only `query`, and a `query` over 200 characters; and a control character (C0 including tab, line feed, and carriage return, U+007F, or C1) in `name`, `description`, any path value, or `text.query` (checked before trimming) is rejected with an error naming the field, identically through the API, MCP, and the CLI's pre-flight validation.
6. At a fixed `now`, following `nextCursor` under `since: c` yields exactly the prefix of the unconstrained list newer than `c`, and stops at `c`; ties on equal `updatedAt` resolve by id; paging with `cursor` reaches pages with no `updatedAt` after all dated pages, and a dated `since` never returns them; a keyword feed never returns them.
7. In MCP, every page-derived string, and every name, description, and definition string value (including the `text` keyword) of every feed, owned by the caller or not, is fenced and marked untrusted; the disclosure `notice` is not fenced; a call without the needed scope is rejected by the route.
8. Only the owner can update; only the owner or an administrator can delete, and the admin route answers `404` for a private feed; the admin route answers `403 ADMIN_REQUIRED` to an administrator's PAT or OAuth access token before any feed lookup; a token without `feeds:write` cannot create, update, or delete.
9. A feed whose `roles` clause names a role the reader cannot see, or a role that has been deactivated, yields the same redaction and `degraded`, and is evaluated, not rejected: as the empty member set, under which an `author` condition whose only selector is `roles` matches nothing in `match` and excludes nothing in `exclude`, while its `users` and `viewer` selectors still apply; a visible role with no members evaluates the same way without `degraded`; naming `everyone` is rejected; no response carries membership information (after RBAC).
10. A username claimed by a new person after the original user was deleted does not retarget a stored feed; an unknown username and an invited, pending, or deleted account's username produce the same validation error.
11. Keyword order is exact, on the Mongo driver and on Elasticsearch and OpenSearch: at a fixed `now`, following `nextCursor` from the first page (through short and empty scan-bound pages) yields, with no gap and no duplicate, exactly the pages the driver matches for the keyword that satisfy every other condition, the lifecycle, and the reader predicate, in `(updatedAt desc, _id desc)` order, including ties on equal `updatedAt` and a corpus where more than 200 pages match and fewer than `limit` pass the metadata conditions; with `since: c` it stops at `c`, and a poller following §5.4 with the upper-bound `newestCursor` misses nothing.
12. No item or cursor of a keyword feed lies past `now` minus the settle window; a page saved inside the window appears only after it; a page whose index entry is stale is dropped, not shown at its old position; a metadata-only feed makes no search driver call.
13. With a driver that does not report the time sort (including a third-party driver without `capabilities()`, and Elasticsearch or OpenSearch before the index rebuild), create, update, and preview with `text` return a `VALIDATION_ERROR` naming the clause and the reason, and a saved keyword feed returns no items and `degraded` naming the clause; `GET /feeds/schema` reports keywords unavailable; a search call that omits the new fields returns the same hits as before on every shipped driver.
14. `POST /feeds` and `PATCH /feeds/{id}` return the disclosure `notice` exactly when the stored feed is `workspace` after the request, and never for a `private` one; the `GET /feeds/schema` description of `visibility` and the `crowi_create_feed` and `crowi_update_feed` tool descriptions state that a workspace feed's name, description, path values, keyword, and usernames are visible to every active user.

## §15 Open questions and recorded decisions

### Recorded decisions

The decisions are specified where they apply: the Mongo-native approach for metadata conditions in §3-§5 (a search-based feed rejected in §1, alternatives in §13); one `text` keyword per definition, evaluated as a time-ordered candidate stream from the active search driver filtered in Page, exact in order, with a scan bound and a settle window, in §4.2, §5.7, and §12.2; the additive plugin contract (time sort, keyset position, upper bound, capability) and the `page_id` mapping field with one index rebuild in §12.2; the keyword phase after the RFC-0026 search authorization filter and before the 2.5 tag in §14; the `roles` meaning and visibility, including the empty member set, in §4.1 and §4.3; sharing and browser-only administrator deletion in §7.1, §8, and §11; the disclosure of shared definitions and the `notice` that states it in §7.2; the control-character rule in §4.1; unconditional MCP fencing of feed strings in §10.1; `updatedAt` as the only sort and cursor key in §4.2; scopes in §9; the RBAC adapter in §5.2; notification readiness in §5.5; scale and indexes in §5.6.

### Open questions

- **OQ-1: role visibility for ordinary users.** Settled by the reads on main: a non-administrator sees the active roles they belong to (the same set as `GET /me/roles`), and an administrator sees every role (`everyone` is never referenceable, §4.3). A wider role directory for ordinary users would be an RBAC change, not a feed change.
- **OQ-2: builder shape in the web UI.** A JSON editor with schema help versus a form over the seven condition types. Decided in Phase 3.
- **OQ-3: index and plan measurement.** Whether the Page indexes and anchored-regular-expression scans meet the target on the largest known wiki is verified in Phase 1; a different index shape may follow the measurement.
- **OQ-4: since safety margin.** The clock-skew gap in §5.4 is documented for the notification stage to decide.

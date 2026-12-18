# RFC-0009: Revision Storage Compaction

- **Status**: Draft (Round 5)
- **Created**: 2026-05-28
- **Related**:
  - [RFC-0002](0002-renderer-plugin-architecture.md) and [RFC-0023](0023-client-agnostic-rendered-ast.md) govern revision rendering and the client-safe AST envelope.
  - [RFC-0003](0003-realtime-collaborative-editing.md) governs collaborative checkpoints and attribution.
  - [RFC-0008](0008-migration-framework.md) provides the implemented boot migration and operator rebuild framework.
  - [RFC-0020](0020-html-artifact-pages.md) defines the HTML artifact body and its delivery rules.
  - [RFC-0021](0021-page-metadata-change-history.md) defines metadata history and the ordering of visible history.
  - [RFC-0026](0026-rbac.md) governs revision authorization, reachability, and protected writes.
  - [RFC-0027](0027-customized-feeds.md) uses the search interface for keyword filters.
  - [RFC-0030](0030-data-import-plugin.md) defines the offline body-history writer.

## Round 5 changes

- Kept the forward chain, including incremental heads. Added the shared body reader, sequential bulk replay, a process-local cache, and the search and backlink changes required by incremental heads.
- Specified a Crowi-owned text delta, integrity checks, page-scoped chain lookup, and a size-ratio rule that also covers HTML artifacts.
- Grounded revision creation, restore, maintenance, and migration in the current API and the 2.1 live-merge path. Split the release into read support in one minor (the reader minor) and default-on write support and verification in the next minor after it (the writer minor). Neither is tied to a roadmap minor: the work has no user-visible feature and rides whichever line is open when it is ready, with the one rule that the writer minor follows a released reader minor.
- Kept the Mongo search driver's existing behaviour for snapshot heads (database predicate, exact totals, no new caps) and scanned only incremental heads in the application. Kept plugin activation unchanged. Bounded snapshot recovery to failures the existing protected writes can already pass.

## Round 4 changes

Round 2 and Round 3 established that collaborative checkpoints persist live recovery state independently of revision history and that storing fewer rendered ASTs accounts for most of the expected savings on Markdown pages. Round 4 resolved the storage and lifecycle choices below.

- **Text deltas (OQ-A).** Store string edits. Per-character blame and per-snapshot CRDT baselines are outside the scope of revision storage.
- **ASTs on snapshots (OQ-E).** The rendered AST is stored on snapshots only. Incrementals, including an incremental head, regenerate it when requested.
- **15-minute gap (OQ-B).** The elapsed time between saves determines the editing-burst boundary. Closing an editor or ending a session does not trigger a snapshot.
- **Depth and size limits (OQ-C).** Denormalized counters bound replay during long bursts and when saves contain large changes.
- **Synchronous reads (OQ-D).** Wait for the requested body and any rendering it needs. Historical views never substitute another revision while waiting.
- **External edits (OQ-F).** API and other external saves use the same text-delta rules as collaborative saves.
- **Operator tools (OQ-G).** Snapshot placement is automatic. Range-anchored comments remain a separate concern of the live editor, with cross-revision anchor restoration outside this RFC.

## Summary

Crowi stores a full body for each saved revision and normally stores a rendered AST for each rendered Markdown revision. This RFC introduces forward chains. A snapshot stores a complete body and may store its AST. Each incremental stores the text changes from its immediate parent and no AST; its display AST is regenerated when requested and kept in the process-local cache. One body reader serves both forms and supplies complete text to page views, history, and search.

One minor (the reader minor) ships the reader and storage format. A later minor released after it (the writer minor) enables incremental writes by default. Existing full revisions remain full, including historical v1.x revisions.

## Motivation

Collaborative checkpoints and frequent saves repeatedly store large bodies whose changes can be small. Markdown pages also store derived trees, which can cost several times as much as the text itself. Reducing both copies lowers the amount of revision history stored, backed up, and replicated. HTML artifact pages can also benefit when adjacent bodies are similar.

## Goals

- Reduce revision storage while preserving exact Markdown and HTML bodies, checkpoint semantics, attribution, revision identity, and history ordering.
- Keep reconstruction work bounded. Retain the public response shape with a complete string whenever an endpoint supplies a body.
- Support rollback from the writer minor to the reader minor with mixed full and incremental history. Avoid a bulk rewrite on upgrade.

## Non-goals

- Historical v1.x delta compression, per-character blame, and range-anchored comments across saved revisions.
- Separate snapshot triggers for editor disconnects or external edits, operator-requested compaction, and settings or environment variables for storage policy.
- Changes to what constitutes a collaborative save or a page metadata event.

## Design

### Storage foundation

A Page points to its canonical saved revision. The collab adapter selects `currentRevision ?? revision` from the captured Page evidence, and protected content writes pin the Page identity, both pointer fields, path, and collab lifecycle version in the existing compare-and-set (CAS). Revision ownership comes from the immutable owning Page id stamped at creation. The display path can change and is reusable. Existing reachability helpers resolve a historical target or populate a Page's canonical revision before the body reader is called. See [collab persistence](../../packages/api/src/collab/persistence.ts#L166), [protected write predicate](../../packages/api/src/service/page-access/protected-page-write.ts#L366), [revision ownership](../../packages/api/src/models/revision.ts#L464), and [revision reachability](../../packages/api/src/service/page-access/revision-reachability.ts#L167).

Page creation and hierarchy seeding, ordinary updates, and collaborative persistence currently prepare full revisions. Collaborative recovery uses the Page's latest Y.Doc checkpoint and a separate expiring update log. See [page writes](../../packages/api/src/models/page.ts#L2265), [ordinary updates](../../packages/api/src/models/page.ts#L2411), [checkpoint preparation](../../packages/api/src/collab/persistence.ts#L461), [Page checkpoint storage](../../packages/api/src/models/page.ts#L892), and [update log expiry](../../packages/api/src/models/page-yjs-update.ts#L90).

### Stored revisions

| Field | Snapshot | Incremental |
| --- | --- | --- |
| `type` | `snapshot` | `incremental` |
| `body` | Full text | Absent |
| `parentRevisionId` | Previous canonical revision when recorded. The first revision has none. | Exact revision whose assembled body the delta edits |
| `baseSnapshotRevisionId` | Implicitly its own id | Id of the snapshot at the root of this chain |
| `delta`, `deltaFormat` | Absent | Serialized text operations and codec version |
| `chainDepth`, `chainBytes` | Both zero. Older snapshots may omit them. | Parent depth plus one and parent byte count plus the encoded delta's UTF-8 byte count |
| `bodyHash` | Optional for full rows | Lowercase hexadecimal SHA-256 of the target body's UTF-8 bytes |
| `contentType` | Markdown or HTML artifact. A missing value means Markdown. | Same normalized type as every row in the chain |
| `renderedAst`, `rendererVersion` | May be present for rendered Markdown | Absent. Regenerated on read. |

The schema already has the `type` enum and defaults to `snapshot`. Relax the unconditional body requirement and validate the required fields for each type on both the model and native staging write paths. Leave the unused `yjsUpdate` field readable for compatibility and store text deltas in the new string field. Preserve per-revision metadata and attribution. The existing guard must budget the actual full document against MongoDB's 16 MiB BSON limit. Count stored body or delta, associated metadata, fields such as `liveWriteBase` when present, and framing. Apply the shared AST budget below to both formats and enforce the actual BSON size before staging. See [revision schema](../../packages/api/src/models/revision.ts#L226), [existing type and Yjs field](../../packages/api/src/models/revision.ts#L349), [body kind](../../packages/api/src/models/revision.ts#L389), [revision preparation](../../packages/api/src/models/revision.ts#L464), [BSON budget](../../packages/api/src/util/revision-size-guard.ts#L25), and [native staging](../../packages/api/src/service/page-access/revision-staging.ts#L65).

Index incremental groups by owning Page and base snapshot id (`{ page: 1, baseSnapshotRevisionId: 1 }`). The root snapshot is fetched by its id and owning Page when needed. The group index makes the normal chain load one indexed range read; parent ids select the exact lineage from that group. Both indexed lookup and primary-key lookup translate to relational columns and indexes. The reader links rows in application code without MongoDB graph operators.

### Strict text deltas

Version 1 stores an ordered JSON array of operations in `delta`, using `["retain", n]`, `["delete", n]`, and `["insert", text]`. A retain copies the next `n` UTF-16 code units of the parent, a delete consumes them without output, and an insert contributes the supplied text without advancing the source cursor. Retain and delete counts are positive safe integers. An empty operation array represents an empty parent and empty result. Applying a delta must consume the whole parent exactly, with no implicit tail, search, fuzzy matching, or normalization. Operations must never split a surrogate pair. Preserve emoji, CJK, and newline sequences exactly, including CRLF. A body that cannot round-trip through the codec and persistence encoding stays on the full-body path.

Crowi owns the wire format and applier independently of the library that computes an edit script. The encoder verifies that applying the produced operations yields the exact intended text before storing a delta. The reader verifies each replayed incremental against its hash before using it as the basis of another step or exposing it to a consumer. The hash detects corruption or a mismatched base.

### Snapshot cadence and limits

The pure `decideRevisionStorage` decision receives the full proposed body, its content type and stored creation timestamp, and a parent state of absent, verified (with metadata and assembled text), or unavailable for delta encoding. A snapshot is required in any of these cases.

- There is no parent, the parent fails integrity verification, or the normalized content type changes.
- The new revision's stored `createdAt` is more than 15 minutes after the previous body revision's `createdAt`. Exactly 15 minutes is still eligible for an incremental. Rename, visibility, and other metadata events have no effect on this clock. See [RFC-0021](0021-page-metadata-change-history.md).
- The proposed depth reaches **50**, or the proposed cumulative encoded delta size reaches **10 KiB**. The count limits replay during sustained bursts and the byte budget limits cumulative parsing work. A single delta must fit within the same byte budget.
- The encoded delta exceeds **75%** of the new full body's UTF-8 byte size, or the encoder cannot produce a valid delta. The ratio leaves room for delta metadata and avoids paying replay costs for wholesale HTML rewrites or large Markdown pastes.

Apply cheap eligibility checks first. Try delta encoding only when each input is at most **128 KiB of UTF-8**. Check the proposed body before resolving the parent for encoding and check the resolved parent before allocating diff workspace. Full-body saves keep their existing size limits. Use an interruptible edit-script generator with a hard budget of **1 million work units** and **8 MiB of temporary workspace**, counting simultaneous scratch allocations and encoded output. Charge code-unit comparisons, frontier steps, traceback and operation emission, including prefix and suffix scans. Stop before crossing either budget or the serialized output cap. Bound serialization and round-trip validation by the same input and operation limits. An exhausted budget or ineligible input selects a snapshot within the same save, for ordinary edits, collab, artifacts, maintenance and imports. Validate these initial encoder limits on the format leaf's fixture corpus. For imported revisions use source timestamps. If either date is unknown or goes backwards in source order, write a snapshot because the gap cannot be established from the pair. Equal known dates remain eligible. An imported history's sequence and provenance stay governed by RFC-0030.

### Reading and replay

The API service layer exposes one body reader for stored revisions, with a single-target operation and batch or stream variants. Its inputs are targets already selected under RFC-0026 reachability and the caller's Page evidence or explicit maintenance authority. Bulk callers supply selected targets in their established response order or use a stream of authorized targets for a page. The reader returns a resolved revision value containing metadata and a complete body string, including a valid empty string. Internal body consumers and HTTP and plugin serializers accept that value. A typed integrity error identifies a selected revision that cannot be resolved, including a missing or foreign row at a canonical pointer, a malformed row, a broken chain, a limit breach or a hash mismatch. Absence is reserved for a selection with no target. Existing conflicts and refusals still apply to moved Pages and denied targets.

```mermaid
sequenceDiagram
    participant Caller as Body consumer
    participant Access as Existing access boundary
    participant Reader as Revision body reader
    participant Store as Revision storage
    Caller->>Access: Select target under caller's authority
    alt Target denied or unreachable
        Access-->>Caller: Existing refusal
    else Target reachable
        Access-->>Caller: Authorized target and Page identity
        Caller->>Reader: Resolve selected revision
        alt Cold incremental
            Reader->>Store: Load snapshot and indexed chain group for this Page
            Store-->>Reader: Snapshot and candidate ancestors
            Reader->>Reader: Follow target parents, replay forward, verify each hash
        end
        Reader-->>Caller: Exact body or integrity failure
    end
```

Authorization precedes even a cache hit. A dependency can be individually inaccessible after a move or visibility change. Applying target reachability to every ancestor would wrongly break authorized reads. Internal lookups therefore pin the owning Page, snapshot group, and exact parent identity. A staged sibling cannot become part of replay simply because it is in the group.

The reader uses a process-local, bytes-bounded LRU keyed by revision id. Cache entries also carry the Page id for scope validation. After a confirmed save, warm the entry with the full body already held by the writer. Admit a reconstructed body only after validation. Immutable bodies let a cached ancestor seed later replay and eliminate the need for invalidation. Each replica fills its own cache. Entry accounting includes the stored string and per-entry overhead, and an oversized entry can be returned without being retained.

Replay follows decreasing depth back to the root or a verified cached ancestor, then applies deltas forward. It validates page, content type, chain root, parent ids and counter consistency. The indexed group may include CAS-losing siblings. Bound the group fetch by row and byte budgets, projecting only replay fields. If sibling count overflows the group budget, use bounded exact-id parent lookups under the same Page and base. Bound decoding and replay independently of stored counters, including depth, cumulative and individual delta bytes, operation count, and assembled-body size. Stored-format read limits must continue to accept valid rows emitted by previous writers, including across a rollback from the writer minor to the reader minor.

Bulk history processing groups selected targets by Page and snapshot. It replays shared prefixes once, walks forward in dependency order, and yields only the selected targets. Bound working memory by processing groups incrementally and keep the caller's response order, for example newest-first history or the order of requested ids. Metadata-only lists issue no body reads.

### Reader adoption inventory

The existing [revision read registry](../../packages/api/src/service/page-access/revision-read-registry-data.ts#L994) is the audit point. Extend its first-party source check to flag direct body reads, presence and shape checks such as `'body' in value` and `typeof revision.body`, inclusion and exclusion projections, and body predicates on stored revisions. Cover native queries, populates and bundled plugins. The SDK boundary below applies to operator-installed plugins. Each body consumer below must resolve the body at the core boundary or receive text already resolved there.

| Surface | Adoption |
| --- | --- |
| Page and portal responses, revision view and bulk history | Identify populated metadata independently of body presence. For body-bearing views, pass resolved revisions to `isPopulatedRevision`, `toRevisionResponse`, `pageToResponse` and the page-detail and portal render paths. Keep metadata-only history separate and add `-delta` to `PAGE_LIST_REVISION_SELECT`. Both single and bulk history use the integrity error contract below. Web revision switching and diffs, mobile clients, CLI `get --revision` and `diff`, and MCP `crowi_get_revision` continue consuming complete API strings. See [page detail](../../packages/api/src/hono/handlers/page.ts#L713), [portal](../../packages/api/src/hono/handlers/page.ts#L1006), [history handlers](../../packages/api/src/hono/handlers/revision.ts#L151), [bulk history](../../packages/api/src/hono/handlers/revision.ts#L225), and [response schema](../../packages/api-contract/src/schemas/page.ts#L112). |
| Revert and trash restore | Resolve the authorized revert source, including HTML pre-inspection. Trash restore retains the current revision and may return or subsequently serve a resolved body. See [revert](../../packages/api/src/hono/handlers/page.ts#L2149) and [trash restore](../../packages/api/src/service/page-history/commands/restore.ts#L110). |
| Artifact stream and download | Use resolved HTML after the existing grant or token check. Compute stream `Content-Length` from the UTF-8 bytes of the final payload after inserting the navigation guard and frame bridge. Compute download length from the UTF-8 bytes of the unmodified resolved HTML. See [stream](../../packages/api/src/hono/handlers/artifact-stream.ts#L114) and [download](../../packages/api/src/hono/handlers/artifact-stream.ts#L185). |
| Attachment references | Use sequential replay for the history scan and the same reader for the head scan. Keep artifact handling and existing scope. See [history references](../../packages/api/src/hono/handlers/attachment.ts#L569) and [head references](../../packages/api/src/hono/handlers/attachment.ts#L673). |
| Collab checkpoint load, compaction, and competing saves | The authorized persistence port returns null only for a Page without a canonical pointer and throws a typed integrity error for an unreadable pointed-to revision. Fail document load if canonical text is required for seeding and fail compaction if the required anti-shrink baseline is unreadable. Preserve live recovery state. Resolve the winner in `tryCoalesce` and resolve historical retry inputs before comparing or merging. Propagate integrity failures past the coalesce fallback and apply no contributor changes on a failed comparison. See [canonical read](../../packages/api/src/collab/persistence.ts#L332) and [winner comparison](../../packages/api/src/collab/persistence.ts#L591). |
| HTTP live merge | In the reader minor, migrate `loadLiveWriteBase` on the 2.1 live-merge path. Resolve the pinned canonical body when the authorized row's live-write metadata requires a merge. Read `liveWriteBase`, `savedBy` and `editVia` from that same row. A healthy row without live-write metadata needs no merge. An incremental head participates in the same merge as a snapshot, including on the first save after rollback. Propagate a typed integrity error when the required base is unreadable. See the 2.1 handler (`packages/api/src/hono/handlers/page.ts:227–263` at `de68d76d2`). |
| Elasticsearch and OpenSearch | Supply resolved text to save-time search projection and to the reindex batch stream. Check indexability on the resolved projection, including valid empty strings, and propagate resolution failures. Keep artifact search path-only. See [projection](../../packages/api/src/util/page-search-projection.ts#L77), [Page batch stream](../../packages/api/src/models/page.ts#L1566), [Elasticsearch](../../packages/plugin-search-elasticsearch/src/driver.ts#L871), and [OpenSearch](../../packages/plugin-search-opensearch/src/driver.ts#L880). |
| Mongo search and keyword feeds | Keep authorized Page candidates, path-first ranking, exact totals and pagination. Keep the raw Revision body predicate for rows that store a body and add the application scan of incremental heads described below. Keep case-insensitive literal substring matching and match snippets. Preserve any additional ordering and cursor guarantees of keyword feeds from RFC-0027. See [Mongo body pass](../../packages/plugin-search-mongo/src/driver.ts#L151) and [query construction](../../packages/plugin-search-mongo/src/query-builder.ts#L71). |
| Backlinks | Keep the save-time detector on the accepted full text already available to the writer. For events that reference a saved revision, including rename without a redirect, resolve its body and re-extract relative links using the new Page path. For bulk extraction, remove the raw-body regex prefilter. Keep the current ownership and artifact exclusions, and pass resolved bodies and existing metadata to the same link detector. The registered rebuild wrapper currently delegates to a stub. See [save-time extraction](../../packages/api/src/models/backlink.ts#L242), [bulk extraction](../../packages/api/src/models/backlink.ts#L305), and [rebuild stub](../../packages/api/src/util/rebuild-backlink.ts#L27). |
| Slack, renderer rebuild, URL replacement, and maintenance writes | Resolve the body after the caller's existing scope checks. Supply plugins with a narrow core operation for the permitted page projection. Keep artifact pre-write comparison tied to the accepted full candidate text. See [Slack excerpt](../../packages/plugin-slack/src/events.ts#L171), [AST rebuild](../../packages/api/src/util/rebuild-rendered-ast.ts#L148), [URL replacement](../../packages/api/src/util/replace-url.ts#L212), [maintenance read](../../packages/api/src/service/page-access/maintenance-page-write.ts#L129), and [artifact pre-write check](../../packages/api/src/models/page.ts#L2024). |
| Migration probes and rewrites | Adopt through the shared published-current-revision scan for wikilink format, wikilink HTML recovery, and file URL replacement. A boot-time probe (`isPending`) treats an integrity failure on one page as a warning naming the page and continues, so one damaged chain cannot stop the server from starting. An explicitly run migration or verification reports the same failure as an error and exits nonzero. See [published head scan](../../packages/api/src/migration/migrations/published-current-revision.ts#L59), [wikilink format](../../packages/api/src/migration/migrations/wikilink-format.ts#L161), [HTML recovery](../../packages/api/src/migration/migrations/wikilink-html-recover.ts#L223), and [file URLs](../../packages/api/src/migration/migrations/files-url-to-attachments.ts#L225). |
| Import and future export | The core importer writes oldest-first through the shared decision and rebuilds its derived data after materializing history. A future history export uses sequential reads. See [RFC-0030](0030-data-import-plugin.md#7-core-write-side-service-contract). |

### Plugin revision access

Plugin activation does not change. Plugins keep their existing `Page` boundary view and model grants. The reader minor adds a typed SDK operation that returns the exact resolved body of an authorized page or revision, and the bundled Slack and search drivers move to it in that minor. From the writer minor, an incremental row has no `body`. A third-party plugin that reads `Revision.body` directly sees the field missing on those rows. The writer minor's release notes and the plugin guide name the SDK operation as the replacement. The plugin compatibility promise of RFC-0001 covers the SDK surface, and the stored shape of a revision row has never been part of it.

### Mongo keyword search over incremental heads

The Mongo driver keeps its current query for every candidate whose head stores a body: the database evaluates the case-insensitive body predicate, and the driver keeps path-first ranking, snippets, exact totals and pagination. Before any incremental is written (the reader minor, and any database the writer has not touched yet) this is the only path, so search behaviour and cost do not change.

Candidates whose head is an incremental cannot be matched in the database. The driver selects them with a type predicate in the same authorized candidate query and passes them in batches to the SDK bulk head reader, which resolves each head under the replay limits and the bytes-bounded LRU. The driver applies the same literal, case-insensitive match and snippet rule in the application and merges the hits into the existing order. There is no per-query candidate cap and no new error status: a query visits every authorized candidate, as it does today. A replay integrity failure on one head is logged and that page is treated as a non-match, so one damaged chain does not take search down. Keyword feeds keep the RFC-0027 scan-limit and cursor rules unchanged, because the incremental scan is part of the same candidate walk.

The cost of the application scan grows with the number of incremental heads. The format leaf measures it on the fixture corpus (cold and warm, no-hit and hit-heavy) before the writer minor ships, and the operator documentation keeps recommending Elasticsearch or OpenSearch for large wikis.

### Save flow and immutability

Existing entry points keep their write authority and side effects. Creation and hierarchy seeds have no parent and become snapshots. Ordinary update, the 2.1 HTTP live-merge path, the collaborative `saveSnapshot` path, revert, and maintenance appends all use the same storage decision on the final accepted text. On `dev-2.1`, the live-merge path reads its stored basis before deciding the accepted body (`packages/api/src/hono/handlers/page.ts:234`, `:1310` at `de68d76d2`). The collaboration orchestrator's `saveSnapshot` name describes saving an editor checkpoint. The API adapter decides the physical revision format (`packages/collab/src/save-flow.ts:144`, `:167`, `:219` and `packages/api/src/collab/persistence.ts:461` at the same commit). A historical revert's source supplies text, and its base is the current canonical tip. Trash restore updates the Page and revision display paths without creating a body revision. The core importer uses the same format decision with its own authorized, ordered publication protocol. See [revert](../../packages/api/src/hono/handlers/page.ts#L2149), [restore](../../packages/api/src/service/page-history/commands/restore.ts#L110), and [maintenance writes](../../packages/api/src/service/page-access/maintenance-page-write.ts#L219).

```mermaid
sequenceDiagram
    participant Save as Save entry point
    participant Reader as Revision body reader
    participant Store as Revision storage
    participant Page as Protected Page writer
    Save->>Page: Capture authorized Page evidence
    Page-->>Save: Canonical parent for this attempt
    opt Candidate can use a delta
        Save->>Reader: Resolve that parent's body
        alt Parent verified
            Reader-->>Save: Complete parent text
        else Parent integrity failure
            Reader-->>Save: Typed integrity failure
            Save->>Save: Select snapshot from accepted body
        end
    end
    Save->>Store: Persist candidate with selected format
    Save->>Page: Compare and set the canonical pointer
    alt Save accepted
        Page-->>Save: Confirm this candidate as the result
        Save->>Reader: Warm cache with verified accepted text
    else Save lost
        Page-->>Save: Existing conflict or retry outcome
    end
```

A parent integrity failure selects a snapshot from the accepted full body. Log `revision_snapshot_parent_unverified` with the structured integrity reason. Verification reports the broken history even after a healthy head is published. Authorization, content-kind proof and artifact pre-inspection still apply unchanged. A save that requires the unreadable text to accept its proposed body, such as a required live merge or an empty collab checkpoint that needs an anti-shrink baseline, fails before publication. Non-empty accepted collab checkpoints, full replacements and reverts from a healthy revision establish a new root when they pass the existing protected-write checks as they stand today. Those checks read the current tip row (its content kind, and its publication when staging is enabled), so recovery by edit or revert covers a damaged delta or ancestor whose tip row still exists. A missing or foreign tip row already blocks these writes today; this RFC does not add a recovery path for it. The verification task reports it, and the operator restores the page from a backup. Trash restore of a healthy target keeps its existing pointer and body.

The final comparison uses the protected-write evidence from the same attempt, including its original pointer values. Selecting a freshly reread head at commit time could apply an otherwise valid delta to the wrong revision. A CAS loser may remain in storage under existing staging rules and is never eligible as a base. A retry resolves the newly authorized canonical parent and recomputes both the accepted text as required by its caller and the format decision. An indeterminate commit uses the existing primary readback classification before cache warming, response construction, or save side effects. See [content pointer write](../../packages/api/src/service/page-authorization-write.ts#L479), [collab finalization](../../packages/api/src/collab/persistence.ts#L517), and [staged publication sweep](../../packages/api/src/service/page-access/revision-staging.ts#L231).

A saved body is immutable once any incremental depends on it. Routine tools append a revision when changing a body. A future tool that changes historical bodies must replace whole affected chains, including hashes and bases, and must keep any changed body from reusing a revision id in a running reader's cache. The current wikilink and file URL migrations append through the maintenance writer and also probe live heads during preflight, so both reads and appended writes must work on mixed databases. Renames and renderer metadata updates can change their own fields without changing body dependencies. The page deletion path removes the whole Page's revision set. The source inventory found no ordinary single-revision purge. Any future retention policy has to preserve bases for surviving revisions. See [migration write calls](../../packages/api/src/migration/migrations/wikilink-format.ts#L273), [HTML migration writes](../../packages/api/src/migration/migrations/wikilink-html-recover.ts#L374), [URL migration writes](../../packages/api/src/migration/migrations/files-url-to-attachments.ts#L332), and [whole-page deletion](../../packages/api/src/models/revision.ts#L575).

### Rendered AST

Markdown saves compute metadata and display AST together, because the metadata (TOC, wiki links, mentions, code-block languages) feeds backlinks, search and notifications. A snapshot stores the budgeted AST and renderer version. An incremental stores neither, including when it is the head. This keeps the main storage saving and keeps revision rows immutable after publication: no save ever clears a field on an older row. HTML artifacts keep their pre-inspection and delivery rules and carry no Markdown AST.

After resolving the body, reuse a current-version stored AST under the existing policy for pending renderer nodes. If the AST is missing or stale, as for every incremental, regenerate it synchronously from the requested revision's body through the existing read-time path that already serves rows without a stored AST, and keep the result in the reader's process-local, bytes-bounded cache keyed by revision id and renderer version. A head view therefore pays regeneration once per replica, until eviction or the next save. Factor mention resolution into the display path shared by saves, rebuilds and regeneration, so unknown usernames become plain text in all three. Regeneration uses the current user directory, like a rebuild, and emits no save events or notifications. Keep the regenerated TOC aligned with the regenerated tree and use a fresh `renderedAstArtifactKey` when the tree is recomputed.

Run the same sidecar trimming and AST input-size check on saved, rebuilt and regenerated trees before returning them. Use the full resolved body in the logical full-revision budget for either storage form, so delta encoding gives no extra allowance for display sidecars. Separately check actual storage BSON before writing. Use the RFC-0023 sanitized envelope when the client explicitly negotiates v1, keep the bare Root for other clients, and preserve the Web's `sanitizeWebHast` boundary. See [save-time budgeting](../../packages/api/src/models/revision.ts#L535), [AST input guard](../../packages/api/src/renderer/sanitize-ast.ts#L90), [negotiation](../../packages/api/src/util/rendered-ast-negotiation.ts#L24), and [Web rendering](../../packages/web/src/components/editor/render-mdast.ts#L358).

Regenerating historical revisions is not new work: rows written before RFC-0002 stored ASTs already take this path, with the renderer's existing limits (including those of renderer plugins that call external services). Incrementals make the path more frequent. The reader leaf measures head-view regeneration on the fixture corpus, and if the cache does not keep head views within the current page-view latency, storing an AST on the head becomes an open question for a later round rather than part of this one.

The rendered-AST rebuild keeps its existing scope over snapshots and skips incrementals, which have nothing stored to rebuild. RFC-0030's import writes may omit ASTs on snapshots as today and rely on the post-import rebuild. See [rebuild registry](../../packages/api/src/migration/rebuilds/index.ts#L132) and [RFC-0030 import operations](0030-data-import-plugin.md#14-operations-and-reporting).

### Storage estimate

An illustrative Markdown page with 100 revisions, 10 snapshots, 10 kB bodies, 30 kB ASTs and 0.5 kB encoded deltas for the 90 eligible edits would use about 445 kB of body, delta and AST payload, compared with 4 MB today. This is roughly a ninefold reduction before BSON framing and revision metadata. Most of the difference comes from the 90 incremental ASTs that are not stored. An edit that fails the ratio gate or a chain that reaches a safety limit adds a snapshot. Large replacements and HTML-heavy histories can produce less savings.

The format leaf must measure a fixture of actual successive wiki revisions, including long Japanese lines, ordinary Markdown edits, large pastes, and HTML replacements. Record encoded bytes, snapshot rates, AST bytes, and cold and warm replay cost. The figures above are illustrative and do not claim measured production savings.

## Security

- **Authorize the target first.** Keep RFC-0026's hidden or denied response for an unauthorized or unreachable target, before consulting the cache or reconstructing anything. An authorized target can use same-Page internal ancestors. Keep ancestor ids, deltas, and chain metadata out of public responses and errors.
- **Validate and bound replay.** Enforce the format, page and type scope, depth, cumulative bytes, serialized delta size, operation count, and output ceilings during replay. Cap work before parsing or allocating large strings. An unsupported format, missing parent, cross-page pointer, inconsistent counter, or invalid operation fails closed.
- **Fail on integrity errors.** Body-serving routes map the typed integrity error to the generic internal-error response and log a structured reason. Update both single and bulk history handlers and their OpenAPI contracts in the reader minor with HTTP 500 and the generic internal-error schema. Input validation keeps its 400 response and denied or unreachable targets keep their 404. One bad chain fails the entire bulk response. Internal readers abort the dependent operation on integrity failure, except for the snapshot selection rule for an already accepted full body. Rebuilds and verification must report incomplete work as failure. Search is the one exception: it logs the failure and treats that page as a non-match (see Mongo keyword search). Responses, logs and command reports omit body text, delta payloads and hidden ancestor ids.

## Migration

The RFC-0008 boot framework and `revisions-schema-unify` are already implemented. The migration fills missing or null `type` with `snapshot` and preserves existing bodies and contributors. Offline admin rebuilds may skip boot migrations and migration probes may run before the backfill. Apply the same shape validation in every reader and when normalizing legacy rows. A snapshot, including one with a missing or null `type`, must have a string `body`, no incremental-only fields and zero chain counters or omitted counters. An explicit incremental must satisfy the incremental schema. Other shapes fail validation. Existing v1.x rows remain full snapshots indefinitely. See [boot hook](../../packages/api/src/crowi/boot-steps.ts#L138), [offline rebuild boot path](../../packages/admin-cli/src/commands/rebuild.ts#L188), and [existing backfill](../../packages/api/src/migration/migrations/revisions-schema-unify.ts#L36).

1. **Reader minor: reader and format.** Ship complete incremental read support, including live-merge and coalesce reads, single and bulk history error contracts, offline commands, the SDK read operation and the bundled plugin ports, and the Mongo driver's incremental-head scan. Ship the schema, codec and bounded decision function with it. Production writers still emit full snapshots. Use mixed-format fixtures to exercise the format before production writes begin, including preflight migration probes that run before rendering is available. The reader itself has no renderer dependency.
2. **Writer minor: writer and verification.** Released after the reader minor has shipped. Enable the shared decision by default as part of the release. Keep every emitted format and size within the limits accepted by the shipped reader minor. Writer eligibility is release-defined, with no operator switch or environment variable.

## Operations and verification

Stop all api replicas and other revision writers, take the normal upgrade backup, replace the API, bundled plugins and tools together, and run the existing upgrade steps as applicable before starting the new replicas. During the unsupported window created by skipping the stop, a process older than the reader minor can fail to read a body-less revision. A remaining reader-minor process can read the format and continues to save snapshots.

Rolling back from the writer minor to the reader minor is safe for revision storage, including post-upgrade bodies. Stop all writers before the rollback and restart the compatible components together. A rollback further back with a live mixed database is unsupported, and project support follows the policy of supporting only the latest minor. A pre-upgrade backup is the recovery path to an older deployment and omits writes made after it was taken. See [release policy](../../CLAUDE.md#L227).

Add a read-only `crowi-admin rebuild revision-compaction` verification and statistics task in the RFC-0008 rebuild registry. Stream mixed history through the same validator and replay engine with a cold cache, or bypass cached bodies during verification. Report snapshot and incremental counts, depth distribution, physical payload bytes by component and reconstructed full-body bytes for comparison. Keep any estimate of omitted AST bytes separate from measured stored bytes. Report broken saved chains even if a later snapshot made the current head healthy. Classify abandoned staged candidates separately and exit nonzero on corruption or incomplete verification. Use the same legacy snapshot rule when running without boot migrations. For a stable, complete report, run with revision writers stopped. The task neither rewrites history nor adds a compaction action.

Update the Japanese and English upgrade, v1 upgrade, realtime collaboration, revisions, plugin, CLI and MCP documentation. Document mixed history, rollout and rollback, verification, the SDK read operation that replaces direct `Revision.body` reads, Mongo search cost on incremental heads, and snapshot recovery by edit or revert.

## Alternatives considered

- **Always-full head with reverse deltas.** The current revision would stay cheap to read and raw current-body predicates would keep working. Each save would also rewrite the former head. That couples publication to conversion of an existing revision and complicates retry and concurrent save behavior under protected pointer updates. Forward chains preserve immutable bases and the editing-gap cadence.
- **Batch group compression of historical revisions.** Compressing old history in groups can reduce archive storage, but requires a history rewrite with downtime and verification across an existing database. Forward compaction pays the cost as future revisions are created and retains direct reads of historical v1.x bodies.
- **Yjs deltas.** Historical CRDT replay would require retaining compatible binary baselines. Strict text deltas preserve the saved text without imposing those baselines on existing checkpoints or external saves.
- **Save-count or session-end cadence.** Fixed counts ignore time between edits, and session-end triggers couple a persistence decision to presence. The elapsed-time policy detects the next editing burst at its first save.
- **Persisted full heads or shared cache.** A full-body copy in storage gives back savings and adds a write-consistency problem. A Redis cache tier adds network and serialization cost. Revisit a Redis tier if per-replica cold misses show a measured need.
- **Ship the reader and writer in one release.** This removes the compatible rollback release and lets a missed raw body reader first surface against production incrementals.

## Implementation plan

| Leaf | Target | Deliverables and dependencies |
| --- | --- | --- |
| `revision-body-reader` | Reader minor | Single, sequential and bulk readers, body and AST cache, registry guard and authorization integration. Migrate core and portal responses, history 500 handling and OpenAPI, revert, artifacts, attachments, collab and HTTP live merge, backlinks, migration probes and offline commands. Ship the SDK read operation, port the bundled Slack and search drivers, add the Mongo incremental-head scan, and measure head-view regeneration. May split into a core leaf and a search, backlink and maintenance leaf. |
| `revision-incremental-format` | Reader minor | Schema and index, strict codec and hash validation, pure `decideRevisionStorage` with pre-diff and in-diff limits, fixture measurements, and size-budget changes. Can proceed in parallel with reader adoption. Integrate the codec into read support by release. Production writers remain on snapshots. |
| `revision-incremental-write` | Writer minor | After both reader-minor leaves ship in a release, wire all revision producers, including maintenance appends and the core importer contract. Store ASTs on snapshots only, and publish a snapshot on unusable bases when full text is accepted. Keep protected writes, live-merge inputs, CAS losers and retry behavior, and warm the cache on confirmed saves. |
| `revision-compaction-ops` | Writer minor | Build the verify and statistics task against the format, then verify the released writer behavior with mixed-DB upgrade and downgrade tests. Ship Japanese and English operator docs, rollback guidance, and release notes. |

## Testing strategy

| Area | Required evidence |
| --- | --- |
| Codec and storage | Round-trip exact Unicode, CJK, emoji and CRLF. Exercise empty results, unencodable inputs, malformed counts, operations, formats, hashes and parent links. Enforce target-body and BSON budgets, including metadata and HTML artifacts. Exercise worst-case unrelated inputs at the encoder ceiling, oversized Markdown pastes and HTML replacements. Assert bounded work and temporary allocations and verify that both HTTP and collaborative saves still publish snapshots when the encoder budget is exhausted. |
| Cadence and concurrency | Cover exactly 15 minutes, a longer gap, each depth/bytes/ratio threshold, first revision, content type change, source timestamps, known and unknown import dates, metadata-only events, and overlapping saves. Prove that a CAS loser gains no dependent and a retry encodes against the authorized winning tip. |
| Reader and render parity | Compare all-snapshot and incremental-head fixtures at every body surface in the inventory. Exercise mixed single and bulk responses, full-text diff, past-revision revert, redirects and trash restore, HTML stream length after injection and download length for multibyte text, attachment scanning, collab retry, keyword feeds and backlinks after rename without redirect. Compare identical Markdown across snapshots and incrementals for known and unknown mentions, stored and regenerated ASTs, and a sidecar-heavy tree that fits only after trimming. Exercise negotiated v1 and the Web HAST sanitizer, stable head memo keys, and imported head rebuilds. Assert metadata-only projections exclude body and delta and the guard rejects direct reads, shape checks, predicates and unsafe exclusion projections. |
| Scope, errors and cache | Test denied requests before cache access, same-page internal ancestors with different individual reachability, a cross-page pointer, sibling isolation, cold reads, byte eviction, write-through after a winning save, and verification of persisted data even with a warm cache. Exercise missing and foreign parents, hash mismatches and replay-limit failures. Test generic 500 on single and bulk history, with no ancestor ids or exception details. Verify failed canonical seeds, empty baselines and winner comparisons cannot publish empty or unverified checkpoints. Test authorized full replacement and healthy-source revert over a corrupt tip or ancestor, including a missing tip, plus trash restore of healthy targets. A needed live-merge base failure must leave the Page unchanged. |
| Upgrade and rollback | Upgrade historical v1 snapshots through schema unification, load the mixed database under the reader minor, write incrementals under the writer minor, and roll back to the reader minor. Keep all bodies readable and confirm the reader minor writes snapshots. After rollback, the same live writer's next HTTP edit against an incremental head must preserve collaborator changes absorbed by the preceding save. Exercise CLI rebuild and migration probes without boot backfill using valid untyped snapshots and malformed rows. Verify the operator command reports historical corruption after a repair save, exits nonzero and leaves stored revisions intact. |
| Plugin compatibility | Existing plugins activate unchanged on both minors and on rollback. Exercise the bundled ports and SDK reads of identical snapshot and incremental text, typed failures and authorized batch scope. |
| Mongo search work | Show identical results, totals, snippets and feed pages on an all-snapshot corpus before and after the reader minor. On a mixed corpus, compare the incremental-head scan with the database predicate for Unicode case folding, literal matching and snippets. Measure cold and warm no-hit and hit-heavy scans (candidate count, replay bytes, peak memory, latency) and treat a damaged head as a logged non-match. |

## Open questions

- **Format measurements.** Which bounded diff generator and cache, group fetch and replay workload budgets meet the storage and cold-read targets on the measured corpus? The format leaf records the benchmark and finalizes version-compatible limits before release.
- **Mongo matcher parity.** Which cases need explicit handling so the application match on incremental heads agrees with MongoDB's case-insensitive body predicate (Unicode case folding, literal matching, snippets)? The reader leaf establishes parity on fixtures.
- **Head-view regeneration cost.** Does the process-local cache keep views of an incremental head within current page-view latency? If the reader leaf's measurement says no, storing an AST on the head is reopened in a later round.

# RFC-0030: Offline data import plugins

- **Status**: Draft
- **Created**: 2026-12-11
- **Depends on**:
  - [RFC-0001](0001-plugin-architecture.md) — npm plugins installed in the runner and the public plugin SDK.
  - [RFC-0026](0026-rbac.md) — Roles, memberships, complete policy snapshots, path-based inheritance and invariant-preserving authorization operations.
- **Related**:
  - [RFC-0008](0008-migration-framework.md) — offline operator commands, forward migrations, rebuilds and snapshot recovery.
  - [RFC-0009](0009-revision-storage-compaction.md) — body history and revision storage.
  - [RFC-0014](0014-auth-provider-plugins.md) — explicit identity linking and portable, relation-shaped persistence.
  - [RFC-0021](0021-page-metadata-change-history.md) — typed page history, sequences and durable materialization.
  - [RFC-0023](0023-client-agnostic-rendered-ast.md) — canonical Markdown, renderer ownership and client-safe projections.
  - [RFC-0025](0025-structured-logging.md) — redacted structured diagnostics.
  - [RFC-0028](0028-discord-sign-in-role-sync.md) — external Role mappings and the distinction between imported membership and ongoing provider ownership.

## §0 Summary

A data import plugin reads an external wiki through its API or export files and converts it into a versioned intermediate bundle. Source-specific packages such as `@crowi/plugin-import-notion` and `@crowi/plugin-import-confluence` supply that read side. Crowi core owns bundle validation, target planning, users, the page tree including portals, body history, Roles and access policies, attachments, rewritten links, interruption recovery, derived data and final verification.

The operator runs `crowi-admin` from a runner project. Source preparation and static validation can happen before downtime. Target planning, writing, rebuilding and verification happen with every api instance and every other target writer stopped. After a passing report, the operator starts the instances and the imported wiki is available. There is no import screen, HTTP import endpoint or online import.

Three defaults protect identity, access and history. A newly imported person cannot sign in; an operator may instead explicitly map that person to an existing Crowi account. A page whose source permissions are unavailable or cannot be reproduced requires an explicit operator-specified access policy, or the import stops before writing. When a source supplies body history, the first contract and core writer preserve its authors, order, timestamps and current pointer; a source that supplies only the latest body declares that limitation.

The bundle is a fixed, inspectable input, not a database dump. Plugins never receive a target database, writable repository or authorization capability. The core writer is a Crowi service contract with opaque references; its implementation can move to a different datastore without changing source plugins. This RFC defines the architectural contract; §18 lists the technical decisions required before implementation specs are approved.

## §1 Motivation and current structure

Moving a wiki means more than copying Markdown. A page can depend on a missing parent, a portal, a group, an author, an earlier revision, a linked page and several attachment blobs. A converter that writes pages as it discovers them cannot yet know their final paths or whether the target can reproduce their permissions. An interrupted write can leave a stored entity without its source mapping, and a copied attachment URL can expire before anyone opens the imported page.

A common intermediate contract separates those source problems from Crowi's invariants. It also lets an operator inspect losses and permissions before downtime, repeat a trial import with the same bytes, and recover without reconnecting to the source.

The relevant existing boundaries are:

| Existing boundary | Consequence for import |
| --- | --- |
| The SDK has storage, search, auth, notifier, mail, renderer, hooks and routes, but no importer (`packages/plugin-api/src/plugin.ts:230`). The admin CLI has no import namespace (`packages/admin-cli/src/cli.ts:40`). | The import capability and commands are additions; this RFC does not describe an existing importer. |
| Runner configuration and resolution use the runner's dependencies, validate the plugin export and name, and resolve transitive requirements from their owning package (`packages/runner/src/config-file.ts:5`, `packages/runner/src/resolve-plugins.ts:54`, `:114`, `:134`, `:143`). | Import uses the same package resolution. The present loader is CJS; a separate ESM loader is not introduced here. |
| Admin commands resolve the runner's installed api and lazily load a narrow compiled façade without starting HTTP (`packages/admin-cli/src/commands/migrate.ts:74`, `:95`; `packages/api/src/migration/cli-api.ts:8`). | The operator command calls core locally, without weakening HTTP authentication. |
| CLI initialization includes encryption, models, config, renderer and plugins, while omitting some server listeners (`packages/api/src/crowi/index.ts:350`, `:365`, `:389`, `:444`, `:492`). | Reusing CLI boot is useful but does not prove preparation or dry-run is free of writes. Import needs explicit lifecycle profiles (§6). |
| Plugin model access is restricted; authorization models are denied and Page is a restricted view (`packages/plugin-api/src/context.ts:7`, `:18`, `:88`; `packages/api/src/plugin/authorization-models.ts:1`). | Source conversion gains no generic target write access. |
| Page creation requires a creation authority and activation snapshot, rejects occupied paths, and can use staged hierarchy creation (`packages/api/src/models/page.ts:291`, `:2120`; `packages/api/src/service/page-access/hierarchy-creation.ts:47`, `:67`). | A loop of ordinary page creation calls or direct inserts is insufficient. The import writer must preserve this boundary. |
| Revision preparation owns rendering, metadata and the storage-size guard (`packages/api/src/models/revision.ts:475`); attachment saving requires both a blob and an Attachment record (`packages/api/src/hono/handlers/attachment-save.ts:83`, `:100`). | Import reuses or extracts these invariant-preserving services, rather than copying their HTTP handlers. |
| Migration and rebuild runners already have progress, interruption and bounded concurrency, but nothing that records an import (`packages/api/src/migration/types.ts:70`, `:111`; `packages/api/src/migration/runner.ts:174`, `:237`, `:284`). | Import shares operational conventions, with its own durable state. |

The renderer already parses Markdown and transforms it through the registered pipeline (`packages/api/src/renderer/pipeline.ts:408`). Web rendering uses a shared sanitization boundary (`packages/web/src/components/editor/render-mdast.ts:281`, `:327`, `:358`; `packages/api/src/renderer/sanitize-ast.ts:29`). Import uses these boundaries; it neither accepts a plugin's precomputed AST as authoritative nor invents a parallel renderer.

## §2 Goals and non-goals

### §2.1 Goals

- Add source-specific readers through the runner's npm dependencies without rebuilding the api.
- Preserve stable source identity, people, static membership, page and portal hierarchy, available body history, access semantics, attachments and internal references.
- Make missing information, static conversions and operator replacements visible before writing and in the final report.
- Support a new prefix in a non-empty wiki, explicit mappings to existing people and Roles, and safe resumption of the same fixed import.
- Keep target invariants, storage abstraction and rendering under core ownership.
- Require a verified, consistent target before service restart, and provide a defined recovery path when an import fails.

### §2.2 Non-goals

- An admin UI, a new HTTP import endpoint, live import or continuous source synchronization.
- Generic overwrite, merge or upsert of existing pages, or automatic reconciliation of a changed source dataset.
- Migrating source passwords, password hashes, sessions, API tokens, administrator status or active sharing credentials.
- A universal ACL engine capable of reproducing every external dynamic condition.
- Importing source comments, labels/tags, reactions, watchers and other page-attached data in the first contract. An adapter must still emit a diagnostic whenever the extraction contains such data, and the plan blocks until the operator accepts the scoped loss, so nothing disappears silently. A later contract version can add record types (Crowi has a Comment model, `packages/api/src/models/comment.ts:53`).
- A sandbox for npm packages, a complete datastore abstraction for the application, or a PostgreSQL adapter implementation.
- An automatic rollback transaction covering the whole database and attachment store.
- Fleet heartbeats, replica admission, live version checks or two-phase cutover fences.

## §3 Responsibilities and identity

**Source preparation** is the interval from opening an API or export to sealing a complete bundle. **Target application** is the interval from accepting a target-bound plan to finishing writes and derived data. Their checkpoints are independent.

A **source reference** is `(sourceInstance, datasetIdentity, entityKind, sourceId)`. The source instance identifies an external deployment or workspace, the dataset identifies the stable selection being migrated, and the kind separates, for example, a person ID from a page ID. Names, email addresses, URLs and discovery order are not identity.

A **migration identity** associates that dataset with one target and destination prefix. A different workspace or destination prefix is an explicitly different migration. A **run** is a durable execution attempt against a sealed bundle and plan; a resume continues the same plan, rather than creating unrelated targets. Dataset identity is not regenerated randomly for every preparation attempt. Changed source content produces a different bundle digest and cannot silently reuse an old run.

The source plugin owns source authentication, parsing, source identity resolution, Markdown conversion and translation of source access semantics. Core owns bundle packaging, structural validation, target mapping, allocation, authorization validation and all target writes. The operator owns explicit account/Role mappings, replacement permissions, accepted conversion losses, the maintenance window and the restart decision based on the report.

## §4 Source plugin contract

An optional import capability is added compatibly to `CrowiPlugin`. It describes the source identifier, accepted inputs such as API, archive or directory, supported import contract versions, adapter version and readable entity capabilities. Import contract version, bundle schema version, adapter version, SDK version and renderer pipeline version remain separate.

The logical read-side operations are:

| Operation | Input and output |
| --- | --- |
| `check` | Checks credentials, scopes, source reachability, input format and archive completeness. Returns bounded diagnostics and declared capabilities; it changes no target data. |
| `read` | Reads a selection with an optional source checkpoint. Produces typed records with stable source IDs, attachment streams, diagnostics and checkpoint candidates. |

The capability describes both what an adapter can read and what this particular extraction actually obtained. Permission coverage is `absent`, `partial` or `complete` for both pages and attachments, with per-entity reasons and evidence for any attachment-specific restrictions, and history access coverage is declared per page (§10.2). History distinguishes `unavailable`, `current-only` and `available`, including missing intervals. An optional permissions field never means public access, and a failed API request never means an empty membership set or an empty page.

Core's bundle producer consumes a bounded stream rather than loading the whole wiki into memory. A checkpoint is acknowledged only after the emitted records, corresponding blobs and extraction progress are durable. Merely yielding a record does not advance the durable source cursor. A failed or incomplete acquisition cannot seal a successful manifest; excluded material needs an explicit selection or loss decision and corresponding diagnostics.

The read context supplies the selected source, input paths, bounded I/O, progress, cancellation and necessary source credentials. It does not expose Crowi target IDs, database connections, storage keys, trusted access contexts or an `authorized` boolean. It does not require normal `PluginContext.model()` access or server startup.

Plugin-owned settings follow `configSchema` and `@sensitive`, including the existing zod/v3 convention (`packages/plugin-api/src/plugin.ts:130`). Preparation without a target connection can receive secrets through a protected operator input file or an existing secret-supply mechanism. No new environment variable is introduced. Tokens are not serialized into checkpoints, plans or bundles.

### §4.1 Package resolution

The operator installs an importer in the runner project and lists it in `crowi.config.json`. `crowi-admin` selects a registered importer using that runner's resolver, including export, name, dependency and compatibility checks. There is no global discovery directory, implicit npm installation or api rebuild. Unsupported capability versions fail before target writing.

Resolving a module and running all its runtime hooks are different operations. Preparation loads the descriptor and read capability; it does not invoke the full plugin runtime or automatically run plugin migrations. Target writing initializes the required renderer, storage and other services through the controlled CLI lifecycle. A top-level npm module still executes trusted code when loaded: this separation prevents accidental lifecycle effects, not malicious package execution.

## §5 Versioned intermediate bundle

The bundle is a self-contained artifact containing a manifest, typed NDJSON record streams, content-addressed attachment blobs and diagnostics. Core writes and seals it. Application requires neither the source API nor the source plugin to run again: the bundle includes the converted content and all required bytes.

| Record | Required meaning | Core responsibility |
| --- | --- | --- |
| Manifest | Schema version, source kind/instance, dataset identity, extraction selection and times, adapter version, record/blob digests, capabilities, gaps and completion marker. | Check compatibility, completeness and integrity; bind the plan to the sealed input. |
| Person | Source person ID, display name, available email/username claims, missing attributes and their provenance. | Resolve explicit mappings or create an imported, non-signing-in identity with a reserved synthetic email (§9.1). |
| Role and membership | Source Role ID, name, person references, static membership and source ownership. | Map or create Roles, validate membership operations and preserve generations and audit. |
| Page | Source page ID, source parent, title, path candidate, ordinary/portal kind, creator/timestamps and current revision reference. | Apply core path encoding and collision checks (§9.3), distinguish portal twins and preserve hierarchy invariants. |
| Revision | Source revision ID, page/author references, body, explicit oldest-first ordinal, source timestamp or an explicit unknown-date marker, current marker and history gaps. | Validate content, persist source order through history sequences and normal readers, form the parent chain and set exactly one current pointer (§10). |
| Policy | Coverage, inherit/explicit mode, referenced principals, levels, translation evidence, expected access and losses. | Check mapping coverage and canonical bindings; produce effective pointers and versioned grants. |
| Attachment | Source attachment ID, page/person references, filename, declared MIME, size, checksum, bundle blob reference and effective access coverage/evidence, including differences from its page. | Prove access equivalence to the owning page or require an explicit replacement (§8); resolve the type and apply upload limits as for an ordinary upload, allocate storage identity and produce derivatives (§11.2). |
| Link reference | A page/attachment/person/anchor target expressed in source identity, and a reserved location in a converted revision body. | Resolve against the complete mapping, escape correctly and diagnose unresolved targets. |
| Diagnostic | Stable code, severity, source entity/location, missing or transformed information and disposition. | Enforce required operator decisions and produce the verification report. |

The manifest binds every required record stream and blob to its digest; unsupported schema versions, missing bytes, duplicate source identities and contradictory completion metadata are errors. An adapter's general support for history or ACLs does not override a gap reported by this extraction. Preparation may report a complete extraction with a declared source limitation, such as a latest-body-only export; it may not label an interrupted extraction complete.

Markdown is the canonical body input. A source database, macro, XHTML document or block tree is converted by the source plugin. The IR represents content that Crowi can import, rather than an executable source-language AST. SQL, MongoDB updates, scripts and executable transforms are not valid records.

### §5.1 Reference resolution

Link replacement uses a reserved reference table tied to exact locations in each revision's converted Markdown. Locations must designate parser-recognized link, image or supported person-reference positions and bind to the expected original content. Core resolves source IDs after the complete target map is available. It validates the reserved locations, prevents overlap and literal-content collisions, and uses Markdown-aware escaping. It never replaces arbitrary matching strings, code spans or fenced code blocks.

This RFC selects structured, location-bound references rather than raw URL search-and-replace. The final token spelling, location encoding and canonical wire representation remain the schema gate in OQ-1. A literal occurrence of any eventual reserved marker is handled as literal content by that encoding, not interpreted as an implicit reference. No unresolved internal marker may reach a stored body. A genuinely unresolved source destination is either represented as a safe, secret-free source link with a diagnostic under an approved policy, or blocks application. It must not accidentally resolve to an unrelated existing Crowi page.

Every destination in every revision must be classified, including unreserved Markdown links/images, reference definitions, autolinks, supported wikilinks, raw HTML URL attributes and embed destinations. The bundle supplies a complete destination inventory; the static validator independently parses the body and rejects missing, overlapping or contradictory classifications. Each destination is a resolved source reference, a declared external URL, or a diagnostic requiring a scoped disposition before writing. Bare relative and root-relative names are never implicitly accepted as target paths. Target planning repeats classification after rewriting against the target's own origins. Crowi has one configured public origin, `CLIENT_URL` (`Crowi.getBaseUrl()` returns it, `packages/api/src/crowi/index.ts:566`), and `getAppOrigins` silently drops it when it is unset (`packages/api/src/util/link-detector.ts:51-62`); the federated-auth public origin pair (`AUTH_PUBLIC_API_URL` / `AUTH_PUBLIC_WEB_URL`) can name further hosts the deployment answers on. `crowi-admin` runs from the operator's shell and may not see the same environment as the api. The plan therefore takes its target origins from explicit plan arguments, merged with every configured origin it can read; when the resulting set is empty, planning fails rather than classifying every URL as external. The plan and report list the origins used. An absolute source URL on any target origin must resolve through the source map or be converted to inert, visible source-URL text with an accepted diagnostic; declaring it external cannot override Crowi's internal-link semantics. A retained clickable external URL must have an approved scheme and an origin outside the target origins. A diagnostic is not permission to leave an ambiguous live link. Final Markdown, renderer metadata and backlinks must contain only the planned internal targets or declared external destinations; unsupported URL-bearing syntax becomes static text or blocks. This prevents same-host migrations from binding source paths to unrelated Crowi pages.

Fragments and query components are handled separately from source identity; source-specific anchors and title/space resolution belong to the adapter. Existing Crowi query/fragment stripping and decoding are reusable after that translation (`packages/api/src/util/link-detector.ts:15`, `:31`), but do not by themselves resolve an external wiki. Rewriting covers every imported revision, not only the current one. It does not depend on a new interpretation of bare wikilink names.

### §5.2 Artifact protection

The artifact contains private bodies, people, access rules and files. It is stored with restrictive filesystem permissions and handled as sensitive data, as are its plans and reports. Credentials, cookies, source sessions and signed-URL query secrets are excluded. Expiring attachment URLs are consumed during preparation and replaced with blob references. Provenance URLs are retained only after removing secrets.

The bundle is revalidated even when core originally produced it: an operator can edit or replace it. Digests prove consistency of the selected input, not that a source or plugin is trustworthy. Exact layout, hash canonicalization, ordering, evolution and limits are fixed in the schema implementation spec (OQ-1).

## §6 CLI workflow and offline lifecycle

The following command names describe the intended namespace; exact option spelling is finalized with the CLI spec. Their separation of responsibilities is part of the contract.

| Command | Target connection | Effect |
| --- | --- | --- |
| `crowi-admin import sources` | Not required | List the runner's import capabilities. |
| `crowi-admin import prepare` | Not required | Check/read a source, durably capture blobs and seal a bundle. |
| `crowi-admin import validate` | None | Validate the bundle and emit a source-only loss and coverage report. |
| `crowi-admin import plan` | Read-only, during maintenance | Validate target preconditions and mappings; write a plan/report file without target mutation. |
| `crowi-admin import apply` | Required, during maintenance | Recheck the accepted plan and execute core operations. A dry-run has the same no-mutation contract as `plan`. |
| `crowi-admin import resume` | Required, during maintenance | Compare the target with the plan and continue the same input and plan. |
| `crowi-admin import status` | Read-only | Report the run, its completed steps, the last stop and recovery requirements. |
| `crowi-admin import verify` | Required, during maintenance | Check stored data, permissions, blobs and derived-data completion; issue a restart verdict. |

```mermaid
sequenceDiagram
  participant O as Operator
  participant C as crowi-admin
  participant P as Source plugin
  participant B as Bundle producer and validator
  participant W as Core planner and writer
  participant T as Target services and storage
  participant V as Rebuild and verification
  O->>C: prepare source selection
  C->>P: check, then read
  loop bounded records, blobs and checkpoint candidates
    P-->>B: converted source data
    B->>B: persist bytes and progress
    B-->>P: acknowledge durable checkpoint
  end
  B-->>C: sealed bundle and static report
  O->>O: stop all target writers and secure backups
  O->>C: plan with explicit mappings and policies
  C->>W: bundle validation and read-only target preflight
  W-->>O: target-bound plan and losses
  O->>C: apply accepted plan
  C->>W: recheck preconditions and open maintenance session
  W->>T: planned invariant-preserving operations
  T-->>W: results read back
  W->>V: finalize derived data and verify
  V->>T: rebuild and read back target state
  alt every mandatory check passes
    V-->>O: complete report, eligible for restart
    O->>O: start api instances and other writers
  else incomplete or failed
    V-->>O: partial or recovery-required report
    O->>C: resume safely or restore backups while stopped
  end
```

The immutable input removes external API availability from the downtime window. Durable acknowledgement prevents a source cursor from skipping records whose bytes were lost. Target preconditions prevent a valid bundle from being applied to the wrong wiki or to a changed account. The final gate matters because partial policies, attachment metadata or derived indexes can expose incorrect results after restart even when every body was successfully written.

### §6.1 Validation and plan binding

Static validation checks the schema and digests, source-ID uniqueness, all references, body reservation locations, parent cycles, revision order/current markers, empty-body conversions, complete link-destination classification, page and attachment permission coverage, blob integrity, capability declarations and missing information. It identifies required account mappings, permission replacements and loss decisions without connecting to a target.

Target preflight uses the same input validator and pure planner as application. It checks the target schema and required migrations, RBAC activation state, destination prefix and its entire empty region (§9.3), creatable encoded paths, identity collisions, existing-entity mappings, Role limits/ownership, renderer, storage and enabled search readiness. A target that cannot apply RBAC correctly is rejected with the necessary migration guidance; access is not weakened to make it importable.

A plan includes the bundle digest, relevant adapter/contract versions, target identity, migration identity, prefix, complete proposed path map, account and Role mappings, page/attachment replacement permissions, complete destination classifications, empty-body conversions, conversion decisions and preconditions on referenced existing entities. It reports counts and estimated body/blob volume so the operator can size downtime and backups. Application rechecks these before the first target mutation. A changed plan is a new accepted input and cannot continue a run started with another one. Resume also compares completed steps with the plan (§11).

`plan` and dry-run do not create users, policies or a run row in the target, activation state, credentials, blobs or search entries. Local plan/report files are permitted. Plugin boot hooks cannot be allowed to write incidentally during a dry-run.

### §6.2 Initialization and output

Preparation and static validation use a DB-independent lifecycle. Target preflight is a read-only lifecycle; mutation uses a maintenance lifecycle with the required services and finally-based disconnect. These profiles must be tested against existing CLI initialization, not implemented as an assumption that `initForCli()` is side-effect-free. No source plugin migration runs automatically.

Target commands use the runner's existing configuration and secret supply. Current CLI boot still requires `SECRET_TOKEN`; a stopped HTTP server does not remove that requirement. Renderer/storage/search credentials and encryption settings remain their existing settings. Import introduces no environment variables.

Stdout contains only the selected machine-readable result; progress and logs go to stderr. The implementation follows the shared admin CLI exit-code contract: documented outcomes are success `0`, fatal failure `1`, partial failure `2` and interruption `130` (`apps/crowi-site/content/docs/ja/reference/admin-cli.mdx:76`; RFC-0008). Detailed outcome alignment is part of the lifecycle spec, not a new import-specific convention. An incomplete run is never reported as ready for restart, regardless of whether an individual read-only command succeeded.

## §7 Core write-side service contract

Core exposes a narrow import façade to the admin CLI. It is not a plugin registry of writable repositories and is not an HTTP endpoint. A maintenance session is bound to the target, migration, bundle and accepted plan, and allows only operations in that plan. Source plugins cannot construct the session, creation authority, validated binding or trusted authorization context.

The logical operations are:

| Operation | Contract |
| --- | --- |
| Resolve person | Return the explicitly mapped existing person or create a non-signing-in person with validated attributes. |
| Resolve Role and membership | Create or explicitly map a Role and apply only the planned membership changes through core authorization services. |
| Reserve page identity and path | Allocate stable opaque target references and validate the whole path map, including portals. Reservation does not insert an invalid live Page. |
| Apply hierarchy and policy | Use staged hierarchy and canonical policy operations to establish explicit/inherited access with the necessary versions, pointers and generations. |
| Persist attachment | Verify/upload bytes under the planned key and finalize Attachment metadata and required derivatives. |
| Write body history | Accept validated, link-resolved Markdown, explicit source dates or unknown dates, and write oldest-first with durable sequence settlement before advancing; preserve this order through ordinary history readers (§10). |
| Finalize page | Establish the current revision and page metadata through the invariant-preserving page boundary. |
| Finalize and verify run | Finish required materialization/rebuilds, read back invariants and record completion only on success. |

Each mutation receives a source reference and stable idempotency operation key, and returns an opaque target reference plus `applied`, `already-applied`, `conflict` or `recovery-required`. Conflict is distinguishable from a retryable failure. No Mongo ObjectId, Mongoose document, update operator or embedded datastore schema appears in the public source contract.

People and Roles must be resolvable before references to them are committed. The full page/attachment/person map must exist before final body links are committed. Identity reservation is logical: the actual mutation order for page, staged hierarchy, policy and revision/current pointer must respect existing writers. It must not create bodyless invalid Pages and promise to repair them later. Final authority and activation sequencing are implementation gates (OQ-5).

Core reuses hierarchy creation, binding normalization, digest/snapshot validation, authorization operation recovery, revision preparation and storage services. Canonical binding helpers live in `packages/api/src/service/page-access/policy-bindings.ts:230`, `:477`; the admin operation boundary is `packages/api/src/service/page-access/admin-operations.ts:103`. New terminal page writes and revision reads join the write inventory and source scan (`packages/api/src/service/page-access/page-write-registry.ts:4`). The common service-layer work must share ownership of mutation, emission and invalidation with this façade, rather than defining two competing writers (OQ-7).

### §7.1 Fixed offline side-effect profile

Offline import is one core-defined operation profile. It sends no mail, invitation, mention notification, webhook or live broadcast, and performs no per-entity search update. It does not expose combinations of arbitrary `skipSideEffects` flags.

Rendering during the run permits no network communication and runs no renderer plugin code. Normal revision preparation dispatches renderer plugins with a page ID (`packages/api/src/models/revision.ts:510`), and dispatch can call PlantUML with reversibly encoded body text or fetch a link-card URL (`packages/plugin-renderer-plantuml/src/index.ts:100`; `packages/api/src/renderer/core/link-card/index.ts:80`); registered synchronous transforms and node renderers also run outside dispatch (`packages/api/src/renderer/pipeline.ts:454-460`, `:508-512`). Import therefore adds a core-only metadata entry point: it runs only the core transforms that produce `Revision.meta` (headings, wikilinks, mentions, code languages, raw-space links; `packages/api/src/renderer/core/index.ts:121-130`) with an empty plugin registry, no dispatch, no render cache and no mention resolution. `meta` cannot be skipped: mention notification diffs a new revision's mentions against the previous revision's `meta` (`packages/api/src/events/mention-dispatch.ts:127, :142-143`).

Import stores the converted body and this core-only `meta`, and writes neither `renderedAst` nor `rendererVersion`. The read path serves a stored AST only when its version equals the current pipeline version (`packages/api/src/util/page-response.ts:301`) and otherwise renders on the fly through the normal read pipeline without writing back (`:341`), so imported revisions follow the same path as any revision without a fresh AST. The operator may run the existing `crowi-admin rebuild rendered-ast` after restart to store ASTs for current revisions (`packages/api/src/util/rebuild-rendered-ast.ts`); import does not call it, because that rebuild dispatches renderer plugins. Running it is nevertheless a required step of the maintenance procedure, after the import is verified (§14): turning an `@name` that matches no Crowi user back into plain text happens only when a revision is rendered for saving (`packages/api/src/renderer/pipeline.ts:504`), not on the read path, so until the rebuild stores a save-mode AST, an `@word` in an imported current body shows as a mention link to a user who does not exist. The rebuild covers current revisions only; older imported revisions render on read without that step, as every revision without a fresh AST does today.

After restart, imported pages are ordinary pages: the normal pipeline renders them, with the installed renderer plugins and their own configuration, exactly as it renders a page whose text an editor pasted. This RFC makes no promise about network use after restart beyond what applies to every page. Connections by core to the configured target database, storage and search services are separate from rendering.

Content validation, path uniqueness, policy snapshots, authorization generations, typed page history and sequence/outbox invariants remain mandatory. Import-owned sequence/outbox work must be durably materialized or explicitly settled by the offline profile, so starting the application cannot replay ordinary notifications for every imported historical revision. Suppressing delivery does not mean discarding consistency obligations.

The audit records the actual import and its provenance. External past permission changes, moves or deletions are not invented as typed Crowi events. Body history is stored as actual revisions, not dummy revisions used to manufacture an operation history (RFC-0021).

## §8 Permission translation and mandatory verification

Mapping groups to Roles is only part of access translation. A source may intersect ancestor and child restrictions, while Crowi uses the nearest explicit policy as a complete replacement. The plugin computes the source's effective access using the semantics of the input it actually read, and describes the translated access and evidence. Core validates the result through the existing Crowi evaluator.

Use `inherit` only where it preserves the source meaning. Otherwise materialize explicit effective policies at the necessary boundaries. Synthetic Roles may represent sets of people from the extraction snapshot when that is necessary to express an intersection. The report identifies synthetic Roles, replaced inheritance, Role counts and the effect of later membership edits. This preserves a static snapshot; future source membership and dynamic conditions do not continue to synchronize.

Crowi levels remain `none/read/comment/edit/manage`. `none` is an individual override, not an arbitrary negative Role grant (`packages/api/src/models/page-permission-level.ts:1`; `packages/api/src/models/page-access-canonical.ts:12`). Role/everyone/link composition and exact-person replacement retain RFC-0026 semantics. Source link-sharing tokens are not imported as active Crowi credentials.

### §8.1 Missing or unrepresentable permissions

Unreadable ACLs, unresolved principals, inaccessible ancestors, unsupported negative grants, external link sharing and time/condition-dependent rights require either a faithful translation or an operator-specified replacement policy for the affected scope. Without that concrete replacement, preflight stops before target writing. This includes pages and attachments whose source ACL is entirely absent. Crowi attachment delivery authorizes against the owning page (`packages/api/src/hono/handlers/attachment-stream.ts:312`), with no independent attachment ACL. For each file, the plan must prove that its effective source readers equal the planned owning-page readers, including anonymous/link access and mapped principals. A narrower file ACL cannot be stored unchanged on a broader page. Without equivalence, preflight blocks before any target write unless the operator supplies a concrete replacement covering the attachment and its resulting page-based access. A replacement may narrow the whole owning page (with all resulting body/file access changes disclosed), or explicitly authorize the file to share the page readers. Missing coverage never implies equivalence; visual-loss approval cannot authorize wider file access. No independent attachment-ACL feature is assumed. An explicit public policy is permitted; public access is never inferred from missing data.

The plan binds each replacement to its affected pages, attachments or precisely defined subtree, the principal mapping, levels, missing evidence and expected transformed access. A broad `--force` or acknowledgment that “permissions are incomplete” is insufficient. Permission replacement is separate from accepting visual or content-conversion losses. The report calls a replacement a replacement, not proof of source fidelity.

### §8.2 Destination inheritance

Preflight requires the root, its portal twin and all segment-boundary descendants to contain no existing Pages (§9.3), even when the root itself is absent. Installing an anchor affects descendants outside the imported set as well (`packages/api/src/service/page-access/access-change-capture.ts:276`; `packages/api/src/service/page-access/anchor-resolver.ts:247`); an empty root path alone is insufficient. The import root and necessary subtrees receive explicit planned policies that prevent unintended `everyone` access from an existing ancestor. The import does not alter an existing ancestor's policy. Missing intermediate Pages and portal twins are evaluated separately under segment-prefix inheritance: `/a/b` is not an ancestor of `/a/bc`, and `/a/b` and `/a/b/` remain distinct Pages (RFC-0026 §5).

The import's creation authority grants no reader bypass. Administrators and creators cannot be assumed to read the imported content. If an operator needs access, it is an explicit planned binding. Core rejects a policy with no bindings (`no-bindings`, `packages/api/src/service/page-access/policy-bindings.ts:159`), so a translated policy that grants no one is represented by the steward binding of §8.4 alone; verify reports that consequence rather than silently adding a creator grant. Existing administrator recovery remains the remedy for an accidentally unusable policy.

### §8.3 Verification gate

Every imported Page needs accounted-for ACL coverage: source-derived, explicitly replaced, or inherited with verified equivalent semantics. Verification checks the canonical bindings, effective policy pointers, grant versions and membership generations, then compares expected allow/deny outcomes through the core evaluator for principal descriptors (§8.4). Cases include Role combinations, everyone, person overrides of mapped active people, the steward, the import boundary, missing parents and each portal twin. Every imported attachment also needs coverage and an evaluator comparison of its expected readers against its actual owning-page readers, using the accepted replacement where applicable. Verification checks that no pre-existing Page entered the policy-change region and that existing affected ancestor policies/pointers remain unchanged; an unexpected member blocks completion.

The verification method may use policy/membership equivalence classes rather than enumerating every person against every page, but its coverage and limits appear in the report. Structural validity alone is insufficient. Unknown source permissions cannot be “proven” by testing a guessed policy. Startup eligibility requires this gate even when every incomplete source ACL has an operator replacement.

An overly broad replacement can reveal bodies and attachments after restart; a later correction cannot undo a disclosure. The operator reviews the access report before startup. An overly narrow replacement may lock out intended readers and can be repaired through normal policy administration or recovery. Incorrect policies found before startup are corrected while stopped through an explicitly replanned recovery or a backup restore; they are not patched by silently changing a resumed plan's fingerprint.

### §8.4 Principals that cannot sign in, the steward and hard limits

The Q2 default (an imported person cannot sign in) meets three existing rules. Policy validation rejects a `user` principal that is not active (`inactive-principal`, `packages/api/src/service/page-access/policy-bindings.ts:254`; `packages/api/src/models/user.ts:219`). The evaluator applies `everyone` and every binding to active users only (`packages/api/src/service/page-authorization-evaluator.ts:308-315`). And a snapshot whose `manage` holders have no active member needs a destructive confirmation (`no-actionable-manager`, `policy-bindings.ts:73`, `:113-146`, `:395-406`, `:455-472`). The import resolves them as follows; none of them weakens a rule.

- **Imported people appear in policies only through Roles.** A source grant to an individual imported person becomes membership in a Role: the source group that carried the grant, or a synthetic Role when the grant was individual. Role membership of a person who cannot sign in is stored and has no effect until an administrator activates the person through the ordinary user administration of §9.1, at which point the existing membership applies. A person-level `none` override or exact-person replacement for an imported person cannot be expressed and is treated as unrepresentable (§8.1): the plan blocks unless a replacement covers it. Person bindings remain available for explicitly mapped existing active people.
- **Verification evaluates principal descriptors, not accounts.** §8.3 compares expected and actual access for a principal described by its Role memberships (and, for mapped active people, its user ID), through `evaluateBindingLevel` (`packages/api/src/service/page-access/effective-binding-level.ts:19`), the pure function the request evaluator itself uses, which knows nothing of account status. It never treats an imported person as active to make a check pass. No new entry point into the request evaluator is needed.
- **Every imported policy has an actionable manager, named by the operator.** The plan requires a steward: one existing active Role (for example the administrators' Role) that receives `manage` on every imported policy boundary. The plan states the steward and that its members can read and change all imported content. A policy translated from a source that gave no one access therefore consists of the steward binding alone. The operator may instead accept manager-less policies for a listed scope; core then supplies the destructive confirmation for exactly those snapshots under the import's system publisher, and the plan and report list them as "no actionable manager until a person is converted".
- **Hard limits are planning blockers with a stated remedy.** A person holds at most 64 Roles (`MAX_ROLES_PER_USER`, `packages/api/src/models/user-authorization-state.ts:27`), a policy at most 256 bindings (`MAX_BINDINGS_PER_POLICY`, `policy-bindings.ts:28`), and the system at most 1024 active Roles (`packages/api/src/models/role.ts:28`). Planning counts what the translation would need, including synthetic Roles for ancestor/child intersections, and blocks before writing when any limit would be exceeded. The report names the scope that causes it. The remedies are a replacement policy at a coarser scope, an explicit mapping of source groups to existing Roles, or a narrower source selection; core never falls back to person bindings for imported people or silently drops a grant.

## §9 People, Roles and existing data

### §9.1 People and sign-in

An email in an export is an attribute claim, not proof of ownership of an existing Crowi account. Email matching may suggest a mapping but never confirms one. An operator-supplied mapping or an already trusted mapping table identifies an existing person explicitly. Preparation must also represent people without email, using stable source IDs.

Without such a mapping, core creates the person with the existing suspended status (`STATUS_SUSPENDED`, `packages/api/src/models/user.ts:13-17`) and an import provenance marker on the user (for example the migration identity and source reference; exact name in OQ-2). Every sign-in and claim path already refuses a non-active user: session and token authentication, password and federated sign-in, password reset, email change, OAuth and the realtime credential (`packages/api/src/hono/middleware/auth.ts:343-352`; `packages/api/src/hono/handlers/token-auth.ts:95-111`; `packages/api/src/hono/handlers/federated-auth.ts:788`; `packages/api/src/hono/handlers/password-reset.ts:45`; `packages/api/src/hono/handlers/email-change.ts:75`); invitation accept applies to invited users only (`packages/api/src/hono/handlers/invite-accept.ts:50`); and self-registration with a matching email stops with `email_already_registered` rather than linking (`packages/api/src/services/auth-registration.ts:319-322`). Page-access policy validation and the evaluator treat the person as non-active (§8.4). Authorship and membership are preserved, but no password/hash, identity-provider link, active credential, invitation or activation event is imported. Source titles and administrator flags do not confer Crowi administrator status. Explicit mapping to an existing person does not change that person's authentication settings or activation state.

Every newly created imported person stores a core-generated unique `imported-<reserved-identity>@import.invalid` email, regardless of whether the source supplied an email. This is a declared internal placeholder, never a claimed address or a delivery destination. Core reserves that namespace against ordinary account registration and email updates, including the administrator email change. Source emails remain unverified provenance outside `User.email`; missing email is represented as absent provenance. This satisfies the required, case-insensitive unique email field (`packages/api/src/models/user.ts:284`, `:335`) without treating an exported address as trusted. The plan fixes the placeholder before creation and core collision-checks it; collision is a blocker, not account linking. Target planning reports source-claim and username collisions and uses the shared username validation (`packages/api/src/models/user.ts:252`, `:325`, `:1025`). Missing or conflicting usernames receive a deterministic validated import username shown in the plan.

Suspended users stay visible where attribution is read: their profile (`packages/api/src/hono/handlers/user.ts:68`) and the administrator user list (`packages/api/src/models/user.ts:714`). One read surface hides them: page history drops suspended actors (`toActor`, `packages/api/src/service/page-history/read.ts:501-502`). Before import is enabled it shows suspended actors that carry the import marker. To let an imported person sign in, an administrator uses the existing user administration: change the email to the person's verified address (`PUT /admin/users/{id}/email`), activate the user, and send a password reset. Activation alone does not let anyone sign in, because the person has no password, no identity-provider link and an undeliverable placeholder email. Operating procedure (§14): people who will use the wiki create their Crowi accounts before the import so the plan maps them to existing accounts, and sign-up stays closed until every unmapped person who will use the wiki has been activated this way. Re-attributing history and Roles to an account that someone registered before activation, and linking an identity provider to an activated imported person, remain open (OQ-6).

Missing or unknown authors require an operator mapping or an explicit, reported fallback; silent aggregation into a service account is forbidden. OQ-6 defines the detailed fallback input and attribution representation. The same rule covers creators and attachment authors whose records are absent.

### §9.2 Roles and membership

Imported Roles represent static membership at extraction time. Their provenance is kept in an import namespace distinct from an auth driver's namespace. Existing `(provider, externalId)` Role mapping primitives can be reused (`packages/api/src/models/role-external-key.ts:12`, `:39`), but import does not impersonate a provider or establish ongoing synchronization.

Mapping to an existing Role is explicit. It must disclose any proposed additions and their authority on existing pages, preserve unrelated membership, and pass ownership, cap and authorization-operation checks. It never removes existing unrelated members. A Role owned by an ongoing synchronization provider is not silently adopted or modified by import; an incompatible requested mapping fails planning. Synthetic/import-created Roles remain distinguishable from mapped existing Roles. Role names are globally unique by their normalized form, and `''`, `everyone` and any `inactive:` prefix are reserved (`packages/api/src/models/role.ts:102`, `:118`, `:227-231`). Core allocates every created Role name in planning: `<operator prefix> <source group name>` (the prefix is a plan argument, so an import never claims a bare source name such as `Everyone`), and when the normalized result collides with an existing Role, another planned Role or a reserved name, every member of that collision group takes the deterministic suffix ` #<first 8 hex digits of the source-reference digest>`. A collision that remains blocks planning, as for paths, and `duplicate-name`, `reserved-name` and `limit-exceeded` from core at apply time are recovery-required, never retried under another name. Exact namespace strings and retention are OQ-2.

### §9.3 Paths and non-empty targets

The destination is a new dedicated, creatable prefix. Preflight must find no pre-existing Page at that prefix, its ordinary/portal twin, or anywhere below it at a segment boundary, including independently anchored descendants, drafts, trash, redirects and pending creations/reservations. For `/imports`, both `/imports` and `/imports/` and every `/imports/...` path must be empty; `/imports-old` is outside the region. This is required even when neither root Page exists. Application rechecks the region before mutation; resume permits only entities and reservations proven to belong to the same accepted run and checks all untouched preconditions. Initial import provides no replace/merge mode or silent skip.

Core, not each adapter, maps source titles/path candidates into creatable paths. It derives segments from the explicit source hierarchy, never interpreting a title's `/` as an extra hierarchy edge. A segment retains its spelling only when it passes a segment-level predicate defined by this import, applied before the path-level check: it is non-empty after Unicode NFC normalization; it is not `.` or `..`; it has no leading or trailing whitespace, no control character, and none of `/`, `\\` or `%`; it decodes to itself under the URL decoding Crowi links use; and it is at most 255 UTF-8 bytes. `Page.isCreatableName` (`packages/api/src/models/page.ts:1253`) checks only a whole path against a short pattern list and has no length limit, so it is applied in addition, not instead. A unique segment that passes both keeps its spelling. For forbidden or colliding candidates, the deterministic fallback segment is `import-` followed by the first 16 lowercase hexadecimal digits of the SHA-256 digest of the complete canonical source reference (length-delimited fields), the same digest §9.2 uses for Role names; it is 23 ASCII bytes, contains only letters, digits and hyphens, and is independent of discovery order. Uniqueness is the planner's collision check, not the digest: a digest that collides with another fallback or a retained spelling blocks planning and names both source references. Every member of a collision group receives its own fallback; collisions between retained and fallback spellings are detected too and cause the conflicting retained segment to use its fallback. Any remaining collision blocks planning rather than silently overwriting or repeatedly suffixing. Explicit source ordinary/portal twins may share the mapped base only when their distinct final paths are intentional; unrelated records never share a final path. Parent moves propagate through the complete map before references are resolved.

The full normalized paths, including the operator prefix, are checked with `Page.isCreatableName` and with a whole-path limit of 1024 UTF-8 bytes that this import defines (Crowi has no path-length constant today; the implementation spec confirms the value against index and URL limits). This covers `^ $ * + ? #`, `.md` and `/edit` endings, whitespace-surrounded slashes, URL-like names and reserved top-level names. Invalid prefixes are rejected; source names such as `What is X?`, `C#`, `C++` and `notes.md` use the fallback. Overlong encoded paths block with diagnostics rather than truncate identity. The plan shows every source reference, original candidate, final ordinary/portal path and conversion reason, and validates injectivity after all normalization/decoding used by Crowi links. Link rewriting uses only that final map.

Source parent-child edges help derive paths; they do not introduce a parent-ID hierarchy into Crowi. Intermediate segments may be absent. Creating a portal or another helper Page is an explicit planned entity with a policy and provenance, not an accidental side effect of traversal.

The prefix avoids many page conflicts but does not solve global person, Role or storage conflicts. Updates to mapped existing people and Roles are limited to the scope expressly listed in the plan; unrelated attributes, memberships and policies are preserved. Existing Pages are never brought under import ownership merely because a path or title matches.

## §10 Body history and conversion losses

Available body history is in scope for the first contract and core writer. Each imported page records its supplied revision identities, authors, explicit oldest-first ordinals, source timestamps or explicit unknown-date markers, and exactly one current revision. Source order is authoritative even for equal, missing or non-monotonic dates. The adapter must establish a total order from source evidence, not discovery timing or inferred dates; unavailable ordering evidence is a blocking diagnostic until an explicit scoped ordering conversion is accepted. Core constructs the parent chain and sets the supplied current pointer consistently. If the source current marker is not the final supplied revision, the plan must explicitly model and report that source state or block; it never silently changes the pointer.

Shared revision preparation gains a core-only import input for the stored revision date, a date-known flag and a reserved revision identity. Normal callers retain the current-time default. Today preparation hard-stamps the clock (`packages/api/src/models/revision.ts:478`); calling it unchanged and claiming date preservation is invalid. A known source date is stored exactly with the flag set to known. A source date later than the plan's execution instant is a clock error at the source: it is treated as unknown and reported, so every imported revision is older than any edit made after the import. `Revision.createdAt` stays non-null: many readers sort, compare or parse it (among them `packages/api/src/models/revision.ts:427`, `:446-452`; `packages/api/src/hono/handlers/revision.ts:98`; `packages/api/src/hono/handlers/attachment.ts:570`, `:604`; `packages/api/src/util/page-response.ts:229`; `packages/api/src/service/page-history/read.ts:483`; `packages/api/src/service/page-history/repair.ts:793`, `:932`; `packages/api/src/events/mention-dispatch.ts:142`; `packages/api/src/mcp/tools/page.ts:273`, `:329`; and the web live-update guard `packages/web/src/components/page-view/page-view.tsx:323`, which drops updates when the date parses to `NaN`), and a null there breaks them in ways a reader cannot see. For an unknown source date core therefore stores a placeholder and marks the revision date unknown in a separate field: the placeholder is the date of the nearest earlier revision of the same page with a known date, else the earliest known date in the page's history, else the import execution time; it is never zero or 1970. Ordering never depends on the placeholder (it follows sequences, below). The revision contracts gain an optional, additive `dateKnown: false` marker, and history and diff views show “date unknown” for such revisions; readers that ignore the marker show the placeholder, which is consistent with neighbouring revisions. Import execution time is separate provenance.

On pages that carry history sequences, the current, previous and latest revision are determined by the page's pointer and `historySequence`, never by `createdAt` or `_id`. Every reader that picks a previous or latest revision on such a page goes through the sequence-ordered helper; this includes the mention diff (`packages/api/src/events/mention-dispatch.ts:142`), the attachment's past-reference list (`packages/api/src/hono/handlers/attachment.ts:570`) and the revision lists named below.

Per page, core writes one revision at a time in oldest-first ordinal order. It completes each Page CAS, historySequence allocation, and outbox materialization, and reads them back, before starting the next ordinal. A crash after the pointer write resumes/reconciles that same revision and settles its sequence before advancing; repair must not append an older revision after a newer one. If evidence cannot establish that ordering, resume stops as recovery-required. The writer applies steps serially, and never interleaves a page's history. Planned opaque IDs alone do not establish order.

All imported pages enter RFC-0021 tracked history with settled, strictly increasing sequences corresponding to the source ordinals. Subsequent ordinary edits continue above those sequences. Normal revision lists, multi-revision retrieval, pagination and merged timelines on these pages use sequence order (newest first), not timestamp/ObjectId order or parent-chain traversal. This explicitly changes the date-sorted paths in `packages/api/src/models/revision.ts:439`, `packages/api/src/hono/handlers/revision.ts:153` and `packages/api/src/service/page-access/revision-reachability.ts:193`; authorization/reachability checks remain mandatory. Legacy untracked pages keep their existing ordering. Imported tracked history never falls back to ObjectId order when a sequence is missing: it reports an incomplete/corrupt history and requires reconciliation. Therefore monotonic ObjectId allocation is not a correctness requirement. Verification exercises ordinary readers as well as stored chains, including equal/missing dates and a mid-history resume.

A source with no history supplies only its latest body and explicitly declares `current-only` or unavailable history. It is imported as a normal revision without fabricated earlier content. A history-capable adapter cannot silently discard supplied history to fit a latest-only writer. History import passes Markdown, metadata and size validation through the extended revision preparation boundary with the core-only metadata entry point (§7.1) (`packages/api/src/models/revision.ts:57`, `:83`, `:475`) and respects RFC-0009 storage semantics. Historical AST freshness and compaction details are OQ-7; they do not remove preservation of supplied bodies.

An empty canonical Markdown body, including an empty historical revision or a container with only children/properties, is stored as the exact non-empty Markdown `*This source revision has no body.*` followed by a newline. This visible core normalization avoids Mongoose's rejection of an empty required string (`packages/api/src/models/revision.ts:234`); it does not create a bodyless Page or silently convert an ordinary page to a portal. The original empty body and its identity are retained in conversion provenance, and the plan lists each affected revision as a declared static conversion requiring acceptance. A literal source body equal to this sentence remains distinguishable through provenance. Whitespace-only bodies are classified explicitly before normalization; no empty revision is discovered for the first time after writes start. The same rule applies to initial/current and older revisions and is replay-stable.

Source-only structures become readable Markdown where possible. An adapter can turn rows into pages plus a Markdown table, or a macro into static text, code or another safe representation. Relations, rollups, dynamic includes, executable embeds and unsupported macros are classified as preserved, static, lost, unsupported or unreadable at the source location. These are declared conversion policies, not claims that every source export contains those features.

Unsupported structures that would discard substantial body content block by default. Approval of a loss is scoped to specific entities and a specific conversion policy in the plan, independently from permission replacements. It never hides secrets or unsafe HTML in comments as a fallback. Original material may be retained as an explicitly planned, validated attachment only when its access and contents are safe; otherwise the material is blocked or the scoped loss is explicitly accepted.

### §10.1 Page timestamps and last update

Page creation and later writes stamp the clock and the acting user (`Page.createPage` sets `createdAt`, `updatedAt` and `lastUpdateUser`, `packages/api/src/models/page.ts:2205-2216`; later writes stamp `updatedAt`, `:2567`), and recent-page lists, page lists and the tree sort or display these fields (`:1290`, `:1612`, `:1936`). The page boundary gains a core-only import input, like the revision date input: `Page.createdAt` is the date of the page's first imported revision (the source's page creation date when it supplies one), `Page.updatedAt` is the date of the current revision, and `lastUpdateUser` is the current revision's author. Unknown dates use the same placeholder rule as revisions. The importing identity never appears as a page's creator or last updater.

### §10.2 Access to older revisions

Crowi authorizes every revision of a page by the page's read access (`packages/api/src/hono/handlers/revision.ts:113`, `:254`, `:263`; `packages/api/src/service/page-access/revision-reachability.ts:46`); it has no per-revision access. Some sources restrict older versions more narrowly than the current body. The capability (§4) therefore declares history access coverage per page: `same-as-page`, `narrower` or `unknown`. A page whose history access is `narrower` or `unknown` blocks planning unless the operator chooses, for that scope, one of: import current-only for those pages, narrow the whole page to the history readers (with the resulting body and file access disclosed, as in §8.1), or explicitly accept that the page's readers also read its history, recorded as a permission replacement and not as a conversion loss. Verification includes history readers in the §8.3 comparisons.

## §11 Durable state, interruption and recovery

The accepted plan is the record of what a run will create. It is an immutable file that fixes, before the first write, every target identifier (people, Roles, pages, revisions, attachments, policies and helper entities), path, name and storage key, the idempotency key of every core operation, and one execution instant used for every operational timestamp. A target entity therefore needs no separate mapping row: whether a step has happened is read from the target itself, under the identifier the plan gave it.

The database holds one row per run, plus the receipts the core operations already keep for their own recovery (authorization operations, page creation receipts, membership receipts and the page-history outbox).

```mermaid
erDiagram
  IMPORT_RUN {
    string id PK "added"
    string migrationIdentity UK "added; one run per migration"
    string bundleDigest "added"
    string planDigest "added"
    string buildVersion "added; a resume on another build is refused"
    string state "added"
    int completedSteps "added; steps below this index are done"
    string ownerToken "added; exclusive claim"
    string ownerProcess "added; operator recovery evidence"
    string lastStop "added; step and stable code"
  }
```

The row is a proposed logical record, not an SDK exposure of a MongoDB collection; the persistence spec finalizes its fields. Several source people can explicitly map to the same existing target person, so a target identifier in the plan is not globally unique. The plan and the sealed bundle are required for a resume. If either is lost, the recovery path is a restore. Because the plan is a file outside the database, it also lists the storage keys of the run after a database restore. A compact source-to-target mapping may be stored on completion if a later feature needs one (OQ-2).

### §11.1 Crash-safe operation protocol

Before any mutation, apply/resume atomically claims exclusive durable ownership of the run with an unguessable owner token and host/process/start evidence. A migration has at most one run, which prevents competing processes from creating separate writable runs. A run that has written nothing can be discarded and replaced by one with a new plan; after the first write, a different plan needs a restore, which also removes the run row. Every change of the run row and every operation submission requires the current token; the writer holds the claim through reconciliation, blobs, page history and final verification. Standalone verify acquires the same claim, or detects an existing owner and refuses to issue a restart verdict; status remains read-only and reports ownership. Internal verification uses the writer's claim. A second CLI fails with the owner's diagnostic before scheduling any mutation or blob upload, even if all api replicas are stopped.

A clean exit releases the claim only after in-flight work is settled or durably interrupted. SSH loss or elapsed time does not release it; there is no automatic expiry/takeover. After an unclean exit the operator must confirm that the recorded process has terminated (or stop it and its in-flight I/O), then explicitly recover the claim using a compare-and-set against the previous token. If death cannot be established, recovery refuses. Reconciliation precedes new writes under the new token. This is exclusive ownership of a local import run, not a replica/fleet coordination mechanism. The persistence spec must prove atomic claiming on supported stores and test two apply/resume/verify processes against one run.

Applying is one fixed, ordered list of steps derived from the plan, executed serially. Each step names a planned target and is decided from what the target shows:

- **Absent**: create it under the planned identifier with a uniqueness or conflict primitive, unless the step was already counted as completed (below).
- **Present and complete**: every field the step declares equals the plan and bundle. The step is done and nothing is written.
- **Present and half done**: one of the intermediate states listed for that kind of step. Continue from it, never with a second identifier.
- **Anything else**: another writer changed it, or the state cannot be explained. Stop and write nothing. The run becomes `conflict` or `recovery-required`, never an unchecked `already-applied`.

The implementation spec gives a table of observed states and actions for every kind of step that touches more than one document: membership, page creation with its first policy, each later revision with its sequence and outbox, and an attachment's bytes and row. Multi-document steps reuse the existing page and authorization operation services under the planned idempotency key, so that a resend reaches the stored operation; the presence of a membership alone does not prove that this run added it. Only declared fields are compared, because some values are stamped by core or depend on the build.

A step is counted in `completedSteps` after it has been read back. A planned entity that is absent below that index was removed after it was created: it is a conflict and is not created again. A completed run accepts only verification.

The MongoDB implementation cannot assume multi-document transactions or silently require a replica set. The implementation specs prove the protocol above with crash-point tests. This RFC does not claim exactly-once writes merely because operation keys exist.

Same-plan replay compares the target with the plan, the bundle and the core receipts. Data changed by a person after restart or by a different run produces a conflict; resumption does not overwrite it. Completed work is checked against its planned final state, or the planned state it had reached at that step, rather than incorrectly requiring the original “does not exist” precondition. Planned preconditions on untouched existing data still apply. Same-input recovery is not incremental synchronization.

### §11.2 Attachment protocol

Attachment storage is outside the database transaction. The plan fixes each file's opaque key, size and checksum. Core verifies or uploads the blob under that key, checks size/checksum/existence, then writes the Attachment record. A crash after upload but before the record resumes by checking and reusing the blob at the planned key; a blob there that does not match and has no record belongs to the run and is written again. The plan attributes unfinished and orphan blobs to the run; retry does not invent another public URL.

Bundle blob deduplication is distinct from target attachment identity. Two pages can share identical bytes without sharing their Attachment row, public URL or authorization. Core's file-uploader service owns target key allocation and any authorization-safe deduplication decision. It fixes each key when the plan is made; the storage driver must preserve and return that key verbatim (`packages/plugin-api/src/registries/storage.ts:22`, `:29`), never choose a replacement. Source metadata cannot select keys or overwrite storage ACLs. The existing storage contract accepts opaque keys and Buffer/Readable values (`packages/plugin-api/src/registries/storage.ts:17`; `packages/api/src/util/file-uploader.ts:9`). Import extracts/reuses a common validated upload service, including the gates currently enforced outside `saveAttachmentFromTmp`, without invoking an HTTP handler. Before any target upload, core reads bounded blob bytes and checks the actual size and checksum against the plan. The type is resolved exactly as an ordinary upload resolves it: the declared MIME, or the known file extension when none is declared, then the same `isUploadAllowedMime` / `UPLOAD_ALLOWED_MIME` policy and configured byte limit (`packages/api/src/hono/handlers/attachment.ts:264`, `:739`, `:754`; `packages/api/src/hono/handlers/attachment-upload-url.ts:177`). The resolved MIME is the value saved as `Attachment.fileFormat`. The import does not inspect content to guess a type. Ordinary uploads do not either, and safety rests on delivery: only listed types render inline, with a sandbox policy and `nosniff` (`packages/api/src/hono/handlers/attachment-stream.ts:96`, `:201`). A stricter import would refuse legitimate files without protecting readers further.

A file whose type or size the wiki does not accept is listed in the plan report. The operator either allows it in the wiki's upload settings, or chooses in the mapping file to leave refused files out: they are not stored, links to them become plain text, and the report names each one. Without that choice planning stops. Apply rechecks policy, size and checksum. Plan and final verification include type, actual size and access equivalence for every stored file.

### §11.3 Interruption and restore

On SIGINT the runner stops starting new operations, lets the current step settle or records it as interrupted, emits a partial report and exits `130`. A forced kill may prevent the last update of the run row; recovery trusts the plan and what the target shows, not the last log line or source cursor. Failures are attributed to the planned step and target.

If reconciliation cannot prove a safe next action, the run requires recovery while writers remain stopped. The operator either completes a safe same-plan resume or restores the pre-import database and attachment state. Whole-run automatic rollback is not promised. Search and generated caches can be rebuilt after restore, and the sealed bundle can be reused.

Backups must cover both database and attachment recovery. Restoring only the database must not trigger deletion of pre-existing blobs. Run-owned added blobs are identified separately from pre-existing objects and removed or reconciled only through the documented recovery procedure. A revised mapping or policy needs explicit replanning and a supported recovery path, or restore; it is never smuggled into the accepted plan.

## §12 Derived data and final verification

Derived state is a completion requirement. Normal per-write delivery is suppressed, but core does not declare success and leave indexing or access repair to the next server startup.

| Area | Required final state and implementation boundary |
| --- | --- |
| Bodies, metadata and rendered AST | Every imported revision has its body and core-only `meta` (§7.1) and no `renderedAst` or `rendererVersion`; the normal read path renders it on first read. Check complete destination classifications and metadata. Historical generation/compaction follows OQ-7. |
| Backlinks and link tables | Generate from the final paths and current revisions. Existing backlink data relates Page and Revision (`packages/api/src/models/backlink.ts:26`). Missing rebuild implementations must be supplied or equivalent deterministic generation integrated into finalization. |
| Search | A driver with a persistent index (it implements the optional `rebuild`, `packages/plugin-api/src/registries/search.ts:180`) is rebuilt through the maintenance context (`packages/api/src/util/search-rebuild.ts:31`); a failure leaves the run incomplete. A driver without one, such as the default Mongo driver (`packages/runner/src/config-file.ts:40`; `packages/plugin-search-mongo/src/driver.ts:195`), queries live data and needs no rebuild: the run records `live-query` and instead verifies that sample queries over imported pages return the expected pages for reader descriptors and none for non-readers. Record `not-applicable` when no driver is enabled. |
| Collaboration | Import no source Yjs checkpoint. New pages must support first-load construction from their canonical current Revision (`packages/collab/src/hooks/on-load-document.ts:43`). Any permitted existing-state maintenance uses durable invalidation, not an ad hoc cache delete. |
| Attachments | Verify each blob's existence, actual size/checksum, type and upload policy, page association, required derivatives and saved body URLs under normal attachment authorization. Verify source/replacement reader equivalence to the owning page (§8.3). |
| Identity and history | Check person/Role references and membership, suspended status, import marker and credential restrictions, unique creatable paths and source references, all revision chains/current pointers, supplied authors/order/dates and date-unknown markers through ordinary readers, Page timestamps and last updaters (§10.1), history readers (§10.2), empty-body provenance, typed events and ordered sequence/outbox settlement. |
| Hierarchy and permissions | Check missing ancestors, portal twins, canonical bindings, effective pointers/grants/generations, coverage and the evaluator comparisons of §8.3. |
| Import state | Verification holds exclusive run ownership. Every step of the plan is done, with no storage key of the plan unaccounted for, unclassified live destination, unresolved internal marker, blocking diagnostic or required unfinished rebuild. |

The backlink rebuild entry point is not a completed implementation (`packages/api/src/util/rebuild-backlink.ts:27`); generating backlinks for the imported pages is implementation work in this feature, not an existing command to invoke and assume successful. The renderer cache rebuild (`packages/api/src/util/rebuild-renderer.ts`) regenerates plugin render caches, is separate from Revision ASTs, and is not part of this feature. The rendered-AST rebuild (`packages/api/src/util/rebuild-rendered-ast.ts`) exists and is the required post-import step of §7.1 and §14, run as an ordinary rebuild outside the import run. The general rebuild runner is a separate boundary (`packages/api/src/migration/rebuild-runner.ts:1`).

Maintenance body rewriting already distinguishes conflict from recovery-required and fixes notification, sequence and live-document effects by operation kind (`packages/api/src/service/page-access/maintenance-page-write.ts:28`, `:69`, `:88`). Those mechanisms inform the shared boundary; they are not themselves a complete importer.

## §13 Security analysis

**Trusted code and untrusted input.** An installed npm plugin is trusted executable code in the process. The SDK prevents misuse of supported APIs, not a malicious module from acting with process privileges. Bundles, archives, source bodies, URLs and attributes are untrusted and always validated. A plugin cannot obtain target creation authority through an IR field.

**Authentication and authority.** Source account identifiers and email claims do not authorize account linking. Passwords, hashes, tokens, source sessions and administrator flags never enter target authentication. An imported person is suspended and has no credential and an undeliverable placeholder email until an administrator changes the email to a verified address and activates them (§9.1); exported addresses cannot claim attribution or memberships. Import authority is separate from page-reader permissions; no creator or administrator content bypass is introduced.

**Permission loss.** Missing ACLs never become public or inherited by default. Operator replacements are explicit, input-bound and verified before startup. Synthetic Roles reproduce only the stated snapshot. A report must not equate a valid target policy with a proven equivalent of unavailable source permissions.

**Archive and file safety.** Reject traversal, absolute or escaping paths, symlink escapes, decompression bombs, oversized bodies, excessive record/blob counts, and unsafe filenames. Reads remain inside the selected bundle/input root. The schema and adapter specs choose bounded limits and streaming behavior; no whole-archive or whole-wiki memory requirement is introduced.

**Attachment fetching.** During preparation, adapters restrict source URL hosts, protocols and redirects, prevent private-network/metadata-service redirection, and bind credential forwarding to approved origins. A self-hosted private source needs an explicit source-specific allowance, not a generic arbitrary-URL fetcher. Tokens and authenticated headers never follow an unapproved redirect. The core writer reads verified bundle blobs and does not fetch source URLs.

**Content and egress.** Imported Markdown and HTML use shared parsing, sanitization and attachment authorization. The import run runs no renderer plugin code and makes no renderer network call (§7.1); after restart, imported pages render like any other page. Scripts, macros and executable embeds are not executed to recreate the source. Retained original material has an explicit policy and loss/provenance record. Offline writes cannot leak bodies through mail, notifications, webhooks or delayed delivery on restart; attachment-fetch host allowances do not authorize renderer destinations.

**Sensitive artifacts and logs.** Bundles, mappings, plans and reports can contain private paths, membership and personal data. Restrict filesystem access, redact credentials and avoid logging whole bodies or raw API responses. Diagnostics use stable codes and identifiers. Retention and cleanup must account for these artifacts as well as recovery needs (OQ-2).

**Replay and storage safety.** Stable identities, input hashes, uniqueness checks and comparison with the immutable plan prevent unchecked duplication or overwrite on retry. Blob checks and row finalization are separate; deduplication cannot merge access boundaries. Restore must preserve pre-existing blobs and unrelated target entities.

## §14 Operations and reporting

The maintenance procedure is the deployment mechanism: stop every api replica and other writer, secure a consistent database backup and attachment recovery point, plan/apply/rebuild/verify, inspect the report, then restart on one compatible build. No runtime fleet coordination is added. An operator who skips the stop or restarts early can expose partially imported data and stale permissions/indexes, or let concurrent edits invalidate the plan. The procedure states that window and requires remaining stopped on failure.

After `verify` passes, the operator runs `crowi-admin rebuild rendered-ast` (§7.1) and then `crowi-admin rebuild backlink` before reopening the wiki to readers; a page whose AST is too large to store does not hold up the restart, because it is rendered on read. The first command renders current revisions with the installed renderer plugins as any rebuild does, and turns `@name` references to people who do not exist into plain text. People who will use the imported wiki create their Crowi accounts before the import, so the plan maps them to existing accounts. Sign-up stays closed after restart until every unmapped imported person who will use the wiki has been activated through user administration (§9.1); otherwise a person who registers first ends up with a second account, and moving attribution to it is OQ-6.

The final report has a stable-code JSON form and a human-readable summary. It includes:

- Bundle, manifest, plan, migration, run and target identifiers and relevant versions.
- Entity counts for created, explicitly mapped, resumed/already-applied, failed and intentionally excluded data.
- Account collisions and mappings, imported identity/credential state, missing people/authors, page and attachment permission coverage, replacements, synthetic Roles and evaluator results.
- Complete path map and encoding reasons, portal handling, revision counts/gaps/order/unknown dates, empty-body conversions, link-destination classifications, unresolved source links, and each conversion loss with its disposition.
- Blob integrity, derivatives, operation/rebuild phase states and all mandatory consistency checks.
- Whether the run is complete and eligible for restart, what remains interrupted or recovery-required, and whether the safe recovery path is resume or snapshot restore.

Warnings may remain after success only when they describe declared source limits or explicitly accepted scoped conversions. Unknown permission disposition, unapproved material loss, failed search or an unfinished operation cannot be a successful startup report. `complete` means the target is consistent under the declared limits and accepted policies, not that every source feature was reproduced.

After restart, an administrator can check the planned prefix in the normal wiki, open current and older bodies, follow cross-page and attachment links and check search with intended reader accounts. These smoke checks complement the mandatory offline verification; they do not replace it or require an import UI.

## §15 Alternatives considered

### §15.1 Record stream into core-owned target staging

A source could stream records/checkpoints directly into a persistent target staging store, with final planning only after acquisition completes. This still needs separate extraction and application records and whole-dataset reference validation. It avoids a public exchange artifact, but couples source acquisition to target storage, adds staging retention and datastore-portability work, and makes pre-downtime validation less independent. The selected bundle can itself be produced through a bounded stream while preserving a fixed input and source-free recovery.

### §15.2 Source plugins calling an imperative writer

A plugin could call core mutation methods as it parses each page. Even with a safe writer, the adapter then owns dependency ordering and retry decisions, mixes source failures with target failures and cannot present the same fixed, inspectable plan before writing. The selected design keeps parsing and translation in the plugin and mutation scheduling in core.

### §15.3 Direct database bulk insert

Bulk insertion would be short but bypasses page creation authority, staged hierarchy, revision preparation, policy versions/generations, sequence/outbox and blob consistency. It also exposes MongoDB semantics to every source package. A core service boundary is necessary even if its first adapter uses MongoDB internally.

### §15.4 Existing HTTP administration APIs

HTTP would require a running api during an explicitly offline operation, lacks a contract for source identities and resumption and risks triggering normal notifications. Admin endpoints also require a web session and administrator status, not a substitute PAT/OAuth token (`packages/api/src/hono/middleware/auth.ts:1`; `packages/api/src/hono/middleware/admin.ts:38`). A local CLI façade preserves that authentication boundary.

### §15.5 Import as a migration

RFC-0008 migrations apply one versioned forward transformation to an existing Crowi database; rebuilds regenerate derived state. Source imports are operator-selected datasets with different source identities, mappings, plans and resumptions. Putting them in the migration applied-history table confuses those lifetimes. Reuse progress, cancellation and maintenance conventions, with a separate import run record.

### §15.6 Online import

Live import would require concurrent edits, ACL visibility, search hydration and blob publication to remain coherent during partial writes. A maintenance window removes that requirement at the intended scale of a few to a few hundred people. Online execution is a separate product capability and is not approximated by best-effort live writes.

### §15.7 A whole-application repository rewrite first

Waiting for every model to have a generic repository would delay the import contract without settling its operation invariants. Exposing a writable generic repository to plugins would also move authority outward. Implement the necessary core service operations and durable primitives here, sharing the common service-layer boundary, while keeping datastore-specific behavior below them.

## §16 Phased implementation plan

Each phase becomes an implementation-ready spec; phases are responsibility boundaries, not permission to omit history, ACL translation, attachments or recovery from the first complete feature. New feature work targets `dev-2.2` under the repository's release-line policy.

1. **Public contracts and fixtures.** Define the optional SDK capability, bundle schema/evolution, streaming/checkpoint contract, source references, reference encoding and validators. Use at least two different fixture sources, including API-style and file-style extraction, to avoid a one-source schema. Specify the decisions in OQ-1 and extraction consistency in OQ-8.
2. **Core writer and durable state.** Resolve people, Roles, policies, page/portal allocation, available revision history and attachments through core services. Specify the actual datastore primitives and crash-safe step protocol of §11.1, the comparison table of every step and the write inventory. Implement the suspended-with-marker representation, the synthetic-email namespace reservation and the page-history display of marked suspended actors (§9.1), and the core-only metadata entry point (§7.1). Implement sequence-ordered normal history readers, the date-known marker and placeholder rule (§10), the Page timestamp and last-update rules (§10.1), validated upload gates and exclusive run ownership. This phase cannot be approved with OQ-5 unresolved.
3. **CLI and lifecycle.** Add source preparation, static validation, read-only planning/dry-run, apply/resume/status/verify, protected input handling, output/exit codes and finally-based cleanup. Separate resolver loading from plugin runtime activation and prove no target writes during preparation, static validation or dry-run.
4. **Source adapters and translation.** Implement source-specific packages with declared input and capability scope, Markdown conversion, people/history/ACL translation, static conversions, attachment acquisition and source-link references. Confirm actual API/export behavior before promising an input mode; no assumption that a particular product always exports ACLs or history. Initial contract tests exercise more than one source shape.
5. **Derived data, verification and recovery.** Implement backlink generation for the imported pages (or the missing backlink rebuild) as part of finalization, search rebuild, permission coverage/evaluator checks, report generation and snapshot/resume procedures. Run end-to-end crash and restore exercises including existing data and external blob storage. No production import is complete before these gates exist.
6. **Operator and contributor documentation.** Document installation, source capability limits, required explicit mappings/policies, downtime, backups, restart and recovery in ja/en, with a minor changeset for the user-facing capability. If implementation changes an HTTP route/contract for shared functionality, regenerate and commit its OpenAPI artifacts through `pnpm check:openapi`; this RFC itself adds no HTTP import API.

## §17 Acceptance and verification strategy

Tests concentrate on observable stored state, real authorization evaluation and injected failures, rather than mocks that repeat the input as output.

| Area | Required evidence |
| --- | --- |
| Package and input boundary | Resolve plugins only from the runner, reject incompatible contracts before writes, and prepare/validate without a target connection. A sealed bundle applies after source access is removed. |
| Fixed plan | Reject changed bundle bytes, wrong target, stale existing-person/Role preconditions and changed operator policies. Dry-run leaves target data, auth state, blobs and plugin lifecycle effects unchanged. |
| People | Explicit mapping is required despite matching email; case-insensitive collisions are detected; missing email is representable; newly created people are suspended with the import marker and produce no activation/invitation. Their profiles, the administrator user list and page history show them as authors. Activation alone does not let anyone sign in; email change to a verified address, activation and password reset do. Reset, registration and provider linking cannot claim an imported person from an exported email. Missing email uses the reserved synthetic address without delivery, and the administrator email change cannot set an address in that namespace. |
| Pages and history | Handle unordered input, duplicate titles, missing parents, `/a/b` versus `/a/bc`, portal twins, supplied author/order/dates/current pointers and current-only sources. Exercise forbidden titles (`What is X?`, `C#`, `C++`, `notes.md`), normalization collisions, reserved prefixes and length failures against the final injective map. Test equal/missing/non-monotonic dates and mid-history resume through ordinary lists, multi-get, pagination and merged history; unknown dates carry the date-unknown marker with a placeholder taken from neighbouring known dates (never 1970), the web live-update guard still applies another user's first edit, and later edits follow imported sequences. Page `createdAt`, `updatedAt` and `lastUpdateUser` follow §10.1, and recent-page lists order imported pages by source dates. Empty current, historical and container bodies use the accepted visible conversion. Enforce size validation and never create invalid live placeholder Pages. |
| Permissions | Reproduce ancestor intersections with explicit policies/synthetic Roles, person overrides of mapped active people and deny outcomes; an imported person's grants are carried by Role membership and take effect after an administrator activates the person. The steward binding is present on every imported policy boundary, or the manager-less scope is listed and confirmed. Plans that would exceed the per-person, per-policy or system Role limits block before writing. Role names colliding with existing, reserved or case-folded names receive the deterministic suffix or block. Missing/partial/unrepresentable ACL blocks before writing without a scoped replacement. Replacement access, public destination ancestors, a steward-only policy and operator access are checked by the real evaluator. Reject an absent `/imports` with existing `/imports/old`, either portal twin, nested anchors or pending creations; allow unrelated `/imports-old`. Verify root-policy installation causes no changes to existing effective permissions outside the import region; explicitly planned existing-Role membership effects remain separately disclosed (§9.2). Narrower/unknown file ACLs block before writing without an explicit attachment replacement; test actual file delivery under the resulting page readers. |
| Links and content | Resolve cross-page, person and attachment references in current and historical bodies, preserve fragments and escaping, avoid code/literal collisions and refuse unresolved reserved markers. Unsafe HTML uses existing sanitization. Unsupported content produces a scoped loss or a blocker. Classify unmarked relative/root-relative links, HTML URLs and source URLs sharing a target origin in every revision, and fail planning when no target origin is known; no accidental target resolution or backlink is allowed. |
| Attachments | The same writer works with local and S3-shaped adapters; expired URLs are consumed during preparation; checksums, MIME, traversal, redirects and credential forwarding are tested. Identical bytes never imply shared authorization. Test refused types, oversized actual bytes, missing declarations and the delivery type, with and without the choice to leave refused files out; nothing is refused after writing has begun. Verify drivers return the exact core-reserved key and crash recovery reuses it. |
| Replay and interruption | Resume at any point, and run verification after completion, without new people, Roles, memberships, Pages, Revisions, attachments or history events. Kill immediately before/after every durable mutation boundary, including blob upload, the update of the run row, current pointer, policy versions and sequence/outbox. Resume safely or explicitly require recovery. Two live apply/resume/verify processes cannot share ownership or upload blobs; an SSH-disconnected owner retains its claim. Test confirmed-death recovery and a crash between a revision pointer write and sequence settlement before the next ordinal. |
| Target drift and restore | Refuse to overwrite a post-import human edit. Exercise database/storage restore without deleting pre-existing blobs or unrelated entities, then rebuild derived state. |
| Completion and egress | Fail a rebuild or permission check and observe an incomplete restart verdict. Successful completion has the required derived state and no mail, webhook, notification or delayed notification replay. PlantUML, link cards, custom renderer transforms and external images in current/older revisions cause no renderer plugin invocation or network request during preparation, dry-run and apply; imported revisions are stored without `renderedAst` and render through the normal read path after restart. After the post-import `rebuild rendered-ast`, an `@word` in an imported current body that matches no Crowi user renders as plain text, and one that matches a mapped person renders as a mention. |

Implementation specs must name the concrete production mutation points, expected failure states and test files. Passing a source parser test or obtaining matching counts alone is insufficient evidence for import correctness.

## §18 Open questions and implementation gates

The operating mode, explicit permission replacement, disabled-by-default sign-in and preservation of available body history are fixed requirements above. The following technical details remain open; none changes those requirements.

- **OQ-1 — Bundle wire format.** Finalize the safe directory layout, record ordering, structured reference/token location encoding, hash canonicalization, bounded sizes and schema evolution rules. §5 fixes the logical records and parser-aware reference boundary; the implementation spec must choose one interoperable encoding and prove literal/code collision safety while streaming large inputs.
- **OQ-2 — Identity lifetime and retention.** Finalize target identity, dataset/migration/run lifetimes, import provider namespace strings and ownership, plan, run-row and artifact retention, and what a verification compares after normal post-completion edits. Preserve sufficient evidence for safe replay without retaining private artifacts indefinitely.
- **OQ-3 — Durable primitives and crash protocol (settled in §11.1).** The immutable plan fixes every identifier, single-document atomicity, unique indexes and compare-and-set decide each step, and the run row and the core operation receipts are the only durable records. No multi-document transaction is used. The Phase 2 specs give the comparison table of every step and failure-injection tests for exclusive run claiming/confirmed-death recovery, every step boundary, per-page ordered sequence/outbox settlement and storage boundaries.
- **OQ-4 — CLI lifecycle and exit integration.** Resolved: preparation and static validation run without a database; planning, status and verification open the target read-only through import-specific compositions instead of the general CLI boot, which runs plugin installation; only apply, recover and discard write. Exit codes: 0 done, 1 failed, 2 wrong input, 3 decisions needed, 130 interrupted.
- **OQ-5 — Import creation authority and activation.** Resolved: an opaque authority bound to the plan, run and claim, issued only by the maintenance composition; pages are created through the existing staged creation under their final policy; only a target on the page permission model with every activation done is accepted, and anything else is refused before writing.
- **OQ-6 — Missing-person attribution and late account binding.** Specify operator mapping/fallback inputs for absent authors and creators, and how intentional fallback attribution is represented without silently assigning history to a service account. Also define how history and Role memberships move to an account a person registered before their imported record was activated, and how an identity provider is linked to an activated imported person (today administrators can remove an identity but not add one).
- **OQ-7 — Shared services and derived history.** Finalize ownership with the common API service boundary, emission/invalidation ports, missing rebuild implementations versus integrated finalization, and compaction behavior. Imported revisions carry no stored AST (§7.1); historical revisions render on read like other revisions without a fresh AST. Preserve all supplied body history regardless of the selected derived-data strategy.
- **OQ-8 — Extraction without source snapshots.** Define source-specific change detection and re-extraction conditions when an API cannot give a consistent snapshot, including checkpoint validity after source changes. A sealed bundle freezes the resulting bytes; it cannot itself prove that extraction observed one coherent source moment. Actual supported API/export scope and completeness evidence belong in each adapter spec.
- **OQ-9 — Evaluating principals that cannot sign in.** Resolved: planning and verification call `evaluateBindingLevel` with a user ID and a Role set (§8.4). It is already shared with the request evaluator and returns a level, not a request authorization.

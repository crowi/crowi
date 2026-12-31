# RFC-0029: AI plugins

- **Status**: Draft
- **Created**: 2026-12-10
- **Related**:
  - [RFC-0001](0001-plugin-architecture.md) — plugin packaging, `configSchema`, `@sensitive`, registries and the plugin context.
  - [RFC-0011](0011-crowi-mcp.md) — the MCP tool surface, scope enforcement and the untrusted-content fence (§10.7).
  - [RFC-0012](0012-crowi-cli.md) — the CLI surface.
  - [RFC-0017](0017-collab-invalidate-on-rename-delete.md) — collaboration invalidation on rename and delete.
  - [RFC-0021](0021-page-metadata-change-history.md) — typed page history events.
  - [RFC-0022](0022-mcp-oauth-connector.md) — how an external agent obtains a scoped credential.
  - [RFC-0026](0026-rbac.md) — page authorization, `PageAuthorizationService`, existence hiding, and the absence of an administrator content bypass.
  - [RFC-0030](0030-data-import-plugin.md) — plugin contracts, principals that cannot sign in, and durable operations.

## §0 Summary

An **AI plugin** is an npm plugin that runs inside the Crowi api process and works on the wiki without a person starting it each time. It declares five things and nothing else: its **trigger** (when it runs), its **input** (what it may read), its **output** (which of six core-owned kinds it may return), its **principal** (the dedicated agent user it acts as), and its **budget** (how many tokens, how much money and how many pages a run may use). Crowi core owns and enforces all five.

The AI never rewrites a person's page body without approval. A plugin returns one of six outputs and core applies it: a **report** (a new page under a fixed location), a **flag** (a marker with a reason, body unchanged), a **proposal** (a change that waits for human approval and is re-checked when applied), a **draft** (a new `draft`-status page in a person's own name for them to publish), **notification text** (a summary beside an existing notification), or an **annotation** (an explanation rendered at display time, stored body unchanged). Every output of a plugin is subject to one disclosure rule, an audience gate: a reader who cannot `READ` every page it was derived from is served nothing derived from it; for a page a plugin creates, this is enforced at creation (§10.2).

Plugins run in-process, attached as a library the way the realtime collaboration engine is (`packages/api/src/collab/attach.ts:103`), and are loaded through the existing plugin manager from `crowi.config.json:plugins`. A small scheduler claims due runs with one atomic MongoDB update and a lease; there is no leader election and no fleet coordination. The LLM provider is core admin configuration with two adapters and a base URL so a self-hosted model can be used; no environment variable is added. External agents that use MCP or the CLI share the proposal flow, the attached outputs and the primitives (§4.3).

Three standalone primitives ship first and are useful without the runtime: a recursive subtree listing without bodies, a batch move from a mapping table with preview and undo, and recording search queries. The first end-to-end AI plugin is a documentation-gap report built from recorded search misses; the first proposal plugin is a portal gardener that keeps a portal's page tree in order. The target release minor is not decided; the three primitives may ship in an earlier minor than the runtime.

## §1 Motivation and current structure

Agents already work on Crowi wikis from outside: a person runs an AI client with the MCP server or the CLI, and the agent reads and writes with that person's credential (RFC-0011, RFC-0012, RFC-0022). That covers a task a person asks for in the moment. It does not cover work that a wiki needs continuously and nobody asks for in the moment — keeping a page tree in order as it grows, finding pages that have gone stale, noticing that people keep searching for something the wiki does not have.

Doing that upkeep well needs three things Crowi does not have today:

- a way to run a plugin on its own initiative, on a schedule or on request, with a cost ceiling;
- a way for an agent's change to wait for a person's approval and then be applied safely;
- a way for Crowi to decide what an agent may read and write, rather than inheriting one person's whole credential.

The material collected from teams that dogfood Crowi (Appendix A) points to the same shape: the judgment (what is disorderly, what a rule should be) belongs to the agent, and the boundaries belong to Crowi.

Line anchors in this document refer to `main` as of 2026-12-23, except those marked `(dev-2.1)`, which refer to `dev-2.1`.

The relevant existing boundaries are:

| Existing boundary | Consequence for AI plugins |
| --- | --- |
| The plugin SDK registers drivers for auth, mail, notifier, search and storage (`packages/plugin-api/src/plugin.ts:230-247`) and routes (`:285`). There is no AI/agent registry. | The AI plugin registry and manifest are additions. |
| `CrowiPlugin` carries an explicit `modelAccess` allow-list (`packages/plugin-api/src/plugin.ts:112`), and `PluginContext.model()` gives full read/write on the granted Mongoose models. | An AI plugin must not receive `modelAccess`; it reads only what core resolves for it. |
| `PageAuthorizationService` (`packages/api/src/service/page-authorization.ts:183-217`) is the sole semantic evaluator. RFC-0026 §6 requires any plugin, job or integration that egresses page content to resolve `READ` through it for the identity it acts for. | Every read and write an AI plugin causes is a decision for the agent principal. No administrator content bypass exists. |
| RFC-0026 access-change plans (`packages/api/src/models/access-change-plan.ts:43`, `packages/api/src/service/page-access/access-change-plans.ts:183`) implement propose → approve → apply with an immutable payload and web-session-only approval. | The proposal model for AI outputs copies this pattern. |
| `PUT /pages` renames one page; `POST /pages/move-preview` (`packages/api-contract/src/contracts/page.ts:169`) previews one page or one subtree. | There is no batch move over unrelated paths and no recorded undo. |
| `GET /search` authorizes under the viewer and re-filters every hit (`packages/api/src/hono/handlers/search.ts:136`, `:211-252`). Nothing records the query. | Search recording is an addition inside that handler. |
| The plugin event bus (`packages/plugin-api/src/events.ts:21`) is in-process. | A page-change trigger that works across replicas needs a durable hook; it is deferred (§7.1). |

## §2 Goals and non-goals

### §2.1 Goals

- Let an AI plugin declare trigger, input, output, principal and budget, and have Crowi enforce every declaration.
- Make every new AI feature expressible as one of six output kinds without changing the frame.
- Keep the promise that AI never changes a person's page body without approval.
- Enforce RFC-0026 for every page the agent reads or writes, with no administrator content bypass, and require model authority for an AI plugin to be enabled at all.
- Prevent a plugin's output from disclosing a page to a reader who cannot `READ` it (§10.2).
- Make sending wiki content to an LLM an explicit administrator decision, with the page scope and the destination stated on screen.
- Give external agents through MCP and the CLI the same proposal flow, attached outputs and primitives.
- Bound cost and page count per run, per day and per month from a ledger of every LLM call, whatever the run's outcome, and stop a run cleanly at a cap.
- Work with one or a few api replicas and an optional Redis, without fleet coordination.

### §2.2 Non-goals

- A sandbox for npm packages, or containment of a malicious plugin. A plugin runs in the api process (§3.2).
- Direct database access for AI plugins, a general-purpose agent tool-calling loop, or letting the model choose Crowi operations.
- Editing an existing page body directly from a plugin.
- A page-change trigger in v1 (§7.1).
- Per-user LLM credentials, per-user budgets, or bringing-your-own-key.
- A hosted model proxy, a model marketplace, or a fixed default model name.
- An AI chat surface or a conversational assistant inside the wiki.
- Leader election, heartbeats, version fences or replica admission for scheduling.
- New environment variables.

## §3 The frame

### §3.1 Five declarations

An AI plugin declares exactly five things. Core reads the manifest at boot, refuses an incomplete or inconsistent one, and enforces each declaration at runtime.

| Declaration | Meaning | What Crowi enforces |
| --- | --- | --- |
| **trigger** | when it runs | run count, time and attempt caps, a per-plugin stop switch, enabled trigger kinds |
| **input** | what it may read | only the declared inputs, narrowed to the effective read scope (§6.2); plugins never touch the database |
| **output** | what it may return | one of the six core-owned kinds; core decides approval, presentation and undo |
| **principal** | who it acts as | a dedicated agent user (active, no credential) and a Role whose only member it is; the level comes from bindings the enabling administrator installs on the scope anchors and the report anchor; every page decision is an RFC-0026 decision; no administrator content bypass |
| **budget** | how far it may go | per-run and per-day/month token, cost and time caps, counted from a ledger of every LLM call; stop and record the usage |

The input, trigger and output kinds are core's vocabulary: a slice may add one as a core change, and a plugin cannot invent one. The AI is free only in choosing what to return within the declared output kind. Core owns the input resolution, the LLM call, the output parsing and every write.

### §3.2 Trust boundary

An AI plugin is npm code running in the api process. The frame constrains what a **well-behaved plugin** and a **manipulated model** can do: a plugin receives only the resolved input bundle and a restricted context, returns typed outputs, and core applies them under RFC-0026. The frame does **not** contain a malicious package: a plugin loaded into the api process can import Node modules and reach whatever the process can reach. Installing a plugin is an operator's trust decision, exactly as for every other Crowi plugin (RFC-0001). The manifest checks below are boot-time validation of declarations, not a security boundary against hostile code.

The model is treated as untrusted input. It can be steered by page content (§16); the frame is the load-bearing defense, because the model cannot name a Crowi operation, cannot widen its scope, and cannot apply anything itself.

## §4 Where an agent runs

### §4.1 In-process, attached as a library

The AI runtime lives inside the api process. It is attached at boot the way the collaboration engine (`packages/api/src/collab/attach.ts:103`), presence (`packages/api/src/presence/attach.ts`) and notifications (`packages/api/src/notifications/attach.ts`) are attached: a small module that takes `crowi` and installs a scheduler loop and the AI plugin context. There is no second process, no separate port, and no worker image.

Why in-process: the resident functions (a gardener that surveys a portal periodically, a librarian that watches for stale pages) and the Crowi-only data (recorded search queries) only make sense where Crowi already is. A separate process would add a deployment surface and cross-process failure modes for no benefit at a few-hundred-user scale.

### §4.2 Plugin loading

An AI plugin is an ordinary npm plugin. The operator installs it in the runner project and lists it in `crowi.config.json:plugins`. The runner resolves it (`packages/runner/src/resolve-plugins.ts`), and `PluginManager` activates it in topological order. An AI plugin exports a manifest through the new registry (§5) and may also use the ordinary plugin hooks for its own configuration screen.

The plugin's own configuration uses `configSchema` and `@sensitive` as any plugin does (`packages/plugin-api/src/plugin.ts:154`). That is for the plugin's own settings, such as an external service it talks to. It is never where the LLM key lives.

### §4.3 External agents share the contract

An external agent that holds a person's MCP or CLI credential (RFC-0022) shares the proposal object and approval flow, the attached outputs (flag, annotation and, once it ships, notification text) and the primitives, through MCP tools and CLI commands that call the same core services. It declares `sources` with each proposal or attached output, core authorizes each declared source against the caller's own `READ` at write time, and every later reader is gated on those sources (§10.2). Core cannot verify what an external agent actually read, so that gate is only as good as the declaration.

A page-backed output from an external agent (a report or a draft) is an ordinary page written with that person's own credential and rights through the existing page API. The audience gate does not cover it; the person carries the same responsibility as for any page they write today. An external agent also gets no Crowi-managed principal, budget or resident schedule: its read range is the person's token and its cost is invisible to Crowi.

## §5 Plugin SDK contract

### §5.1 The AI registry and manifest

`@crowi/plugin-api` gains an AI registry beside the existing driver registries (`packages/plugin-api/src/plugin.ts:230-247`): a `registerAiPlugin` hook on `CrowiPlugin` that registers the plugin's manifest and its run function (§5.2). The manifest is a zod schema validated at activation.

| Manifest field | Shape | Validation at boot |
| --- | --- | --- |
| `name` | the plugin's npm name | must match the plugin record |
| `triggers` | subset of `schedule \| page-change \| request \| display \| mcp-event` | must be non-empty; v1 enables only `schedule` and `request` (§7.1) |
| `requestSurface` | the page or portal screen a person requests a run from | required when `triggers` includes `request` |
| `inputs` | typed input declarations: page metadata, page bodies, link direction, search records, supplied external text, plus a path scope | every declared input must be resolvable by core; no raw model access |
| `outputs` | subset of the six output kinds | must be non-empty; each kind has a fixed core schema; a plugin that declares the search-record input may declare only `report` |
| `capabilityTier` | `small \| standard \| large` | a tier name, never a model name |
| `budget` | per-run page, token and cost ceilings, `maxDurationMs`, `maxAttempts` | must not exceed the administrator's ceilings; a plugin cannot raise them; `maxDurationMs` must be below the scheduler lease |
| `reportLocation` | for `report`, a fixed path pattern | must contain the run-id variable, so every run has its own path; the administrator accepts it on the enable form (it need not lie inside the page scope the plugin may read, §8.2); the report root (the fixed prefix before the first pattern variable) must not exist at first enable, which creates it as an anchor Page (§6.2) |

Boot fails for an AI plugin that declares `modelAccess` (`packages/plugin-api/src/plugin.ts:112`). This is an explicit check, not a silent drop: the error names the plugin and the field.

### §5.2 The AI plugin context

The one entry point is `run(inputs: AiInputBundle, ctx: AiPluginContext): Promise<AiOutput[]>`. `inputs` is the immutable bundle core resolved for this run (§7.2). `ctx` is narrower than `PluginContext` (`packages/plugin-api/src/context.ts`). It has:

- `config<T>()` — the plugin's own settings, with `@sensitive` fields decrypted as for any plugin;
- `ctx.llm.complete({ tier, system, messages, maxTokens, schema })` — core's LLM client, which applies the tier, counts usage against the budget and never exposes the key (§8);
- `log` — structured logging that never includes page bodies or secrets.

Every output in the returned list carries a plugin-supplied `slotKey`, unique within the list (core refuses a list with duplicates). It names the logical output (for example `report`, `flag:<pageId>:<kind>`), not its content (§7.3).

It does not have `model()`, `pageAccess`, the database, the config collection, the LLM key, or a way to write a page. Core validates and applies the returned outputs.

## §6 Principal and authorization

### §6.1 A dedicated agent user per plugin

Enabling a plugin creates (or reuses) one dedicated Crowi user for it and one dedicated Role (`ai-agent:<plugin>`), and adds the agent user as the only member of that Role. That membership write is performed in the enabling administrator's web session and recorded in the administrator audit like any membership change. The agent user is **ACTIVE**. The RFC-0026 evaluator reads the actor from the primary and answers every decision for a non-active actor with `denied: actor-unavailable` (`readActiveUserPrimary`, `packages/api/src/service/page-authorization-evaluator.ts:308-315`, `:522`, `:628`), and a binding applies to active users only (RFC-0030 §8.4, `docs/rfcs/0030-data-import-plugin.md:279`). A suspended agent would be denied every page and the first step of every run would fail. The agent user stores a core-generated `ai-agent-<id>@agent.invalid` address in a namespace core reserves against registration and every email update, the way RFC-0030 §9.1 reserves `@import.invalid`. For a user marked as an agent principal core refuses: forgot-password (no link is minted; the response stays the same 200), reset-token consumption, the administrator password reset, the administrator email change and the self-service email change, setting a password, linking an identity provider, issuing a PAT or OAuth grant, and invitation. That is the "activated, but cannot sign in" state RFC-0030 §9.1 describes (`docs/rfcs/0030-data-import-plugin.md:294-296`), which depends on the placeholder address as well as the missing credential.

An active agent matches the `everyone` Role like any other active user (RFC-0026 §4). That is why the administrator page scope (§6.2, §8.2) — not the Role — is the bound on what the agent may read.

The agent principal is **not** an OAuth client and is not an RFC-0022 credential. External agents keep using RFC-0022 credentials; the agent principal exists only for in-process runs.

**Model authority is required.** Enabling a plugin is refused while the install still runs legacy page authority: legacy authority has no Roles and no policy snapshots, so there is nothing for the agent's Role to be bound into. The enable screen names the requirement and points at the access-change plan that moves the install to model authority (RFC-0026). A fresh install already runs model authority.

### §6.2 Every decision is an RFC-0026 decision

Every page the agent reads is decided by `PageAuthorizationService` for the agent principal at `READ`, through the same service that serves every other reader (`packages/api/src/service/page-authorization.ts:183-217`). Every page it writes is decided at the required level for the agent principal. There is no administrator content bypass.

RFC-0026 semantics apply unchanged, and they bound what a Role can do:

- a Role carries identity and membership only; a **level lives on a binding inside one policy snapshot** (RFC-0026 §3, §4; `docs/rfcs/0026-rbac.md` §3). Creating a Role is not a grant by itself;
- Role bindings combine by highest level and there is no per-Role deny; an exact-user binding replaces the result, including `none` (RFC-0026 §4). An active agent matches `everyone`, which a fresh install binds at `manage` on the root policy (RFC-0026 §4), so the agent's `READ` is normally the `everyone` level.

**The effective read scope** of a run is the intersection of every term that applies to it:

1. what the plugin declared in `inputs`;
2. the **page scope the administrator chose for that plugin** — a list of segment-aware path prefixes (§8.2) — applied by core as a hard filter in the input resolver;
3. the agent principal's RFC-0026 `READ` decision;
4. the requester's `READ` for a `request` run, and the draft creator's `READ` for a run that can produce a `draft` (the requester, or the named owner);
5. for a run that can produce a `report`, the `READ` of every user in the report audience (§10.2).

A run's input is resolved once, so the terms of every output kind the plugin declares apply. A page outside any term is never loaded, so it cannot reach the model. This is why a prompt-injected instruction to "read another page" fails: the resolver has no path to it.

**The bindings enabling installs.** Core writes no policy at output time. The only policy writes are the ones the enabling administrator's enable command performs:

- **read** — where the anchor policy over a scope prefix is narrower than `everyone` (the usual case once an administrator has narrowed the root binding), the enabling administrator adds `ai-agent:<plugin>: read` to the anchor policy covering each scope prefix. That is an ordinary RFC-0026 policy command and requires `MANAGE` on that anchor; if the enabler does not hold it, enabling fails with a message naming the anchor and that a manager of it must run the policy command. The change is recorded in page history like any other policy change. When the policy covering a scope prefix is an ancestor's or the default policy, the read binding raises the agent's RFC-0026 READ over that whole policy scope; the page-scope filter in the input resolver, not the binding, bounds what is loaded, and the enable screen names the policy and how far it reaches.
- **edit at the output destination** — creating a child page needs `EDIT` on the resolved parent scope (RFC-0026 §3, "Create a child Page"). The `edit` binding is placed only on the dedicated report anchor, never on a covering ancestor or the default policy. RFC-0026 does not bound the agent's writes. An active agent matches `everyone`, so on a default install its level is `manage` on every inheriting Page. The bound is the frame (§3.2): plugin code has no write path, and core's output applier performs exactly one page write as the agent principal, creating a child under the plugin's report root, re-decided at `EDIT` for the agent each time. The `edit` binding exists because the report anchor, described next, does not bind `everyone`. A `draft` output is created as the person who owns the draft (§10.1), so it needs **that person's** `EDIT` on the draft destination, not the agent's; the enable screen names the destination and the owner, and a `request` run whose requester cannot create there fails with a message saying so.

**The report anchor.** Enabling a plugin that declares `report` creates the report root (the fixed prefix of `reportLocation` before its first pattern variable) as an anchor Page with an explicit local policy, in one RFC-0026 fenced creation command run as the enabling administrator in their web session. Creation plus a local policy needs `MANAGE` on the resolved parent scope (`docs/rfcs/0026-rbac.md:107`); enabling is refused, naming that scope, when the enabler lacks it. The policy's bindings are exactly: an exact-user `manage` binding for the enabling administrator; any Roles the administrator names on the enable form at the level they choose (never `everyone`); and `ai-agent:<plugin>: edit`. No `everyone` binding, no `linkClaimant` binding. **For a plugin that declares search records**, the anchor may bind only administrators, by exact user, besides the agent's Role: the enable form refuses Roles, a later policy change that binds anyone else is refused, and at each run core refuses to write if a non-administrator other than the agent can `READ` the destination. The restriction is on bindings because RFC-0026 evaluation ignores the administrator flag (`docs/rfcs/0026-rbac.md:146`), has no administrator content bypass (`:337`), and has no built-in administrators Role (`packages/api/src/models/role.ts:118` reserves only `everyone` and the `inactive:` tombstone namespace). By default the readers are the enabling administrator plus those they named. Report pages are created by the agent principal as children that inherit this anchor; core installs or rewrites no policy at output time.

For a plugin that does not declare search records, widening the audience later is an ordinary policy change on that anchor by one of its managers; the change screen warns that reports there are derived from the plugin's page scope.

**No anchor below the report root.** A report is governed by the anchor that resolves for its exact reserved path, so the audience is computed from that anchor. Enabling and running are both refused when any policy anchor exists below the report root; the refusal names that anchor only to someone who may see it. A run also requires that the report root still owns an explicit policy with no `linkClaimant` binding. A run that fails either check is `skipped` with the reason (§7.4).

### §6.3 Applying a proposal runs as the approving person

When a person approves a proposal, the apply runs as the **approving user**, re-checked under their rights at that moment. The agent's Role does not carry into the apply. Page history records which plugin proposed and which person approved and applied it.

The agent's own outputs — a report, a flag, an annotation — are authored by the agent user, and the history labels them as agent-authored. A draft is authored by the person who owns it, with the agent and plugin recorded as provenance (§10.1, §15.1).

## §7 Triggers, scheduling and runs

### §7.1 Trigger kinds

A plugin declares the trigger kinds it uses. In v1 only two are enabled:

| Trigger | Enabled in v1 | Why |
| --- | --- | --- |
| `request` — a person asks on a page or portal screen | yes | the person is present, and the input is narrowed to what they may `READ` (§6.2) |
| `schedule` — a recurring time | yes | the resident functions depend on it |
| `page-change` — a page was created, updated or moved | no | the plugin event bus is in-process (`packages/plugin-api/src/events.ts:21`), so a durable cross-replica hook is needed; and run and cost caps must be proven first |
| `display` — a page is being viewed | no | a display-time run must be fast and cheap; defer until budgets and latency are measured |
| `mcp-event` — an MCP tool call happened | no | search recording already covers the first use case without a trigger |

A plugin that declares a disabled trigger kind is accepted but does not run for it.

**Who may request a run.** A `request` run is made from a web session, by a person who can `READ` the page (or portal) the request is on, from the plugin's declared request surface (§5.1). No token, PAT or OAuth, can request one in the first release. An administrator can also start a test run of any plugin from the admin screen, schedule-only ones included; it runs as a `request` run by that administrator, whether or not the plugin declares the `request` trigger. The requester is recorded as the run's initiator but is not the principal: the run executes as the agent, and the requester's `READ` is a term of its input (§6.2), so nobody can use an agent to read what they cannot open. Request runs are rate limited per person and per plugin through the existing limiter (`packages/api/src/util/rate-limit.ts:140`), and the plugin's daily and monthly caps apply. A requester who cannot `READ` the output sees only an outcome line saying succeeded, failed, stopped or skipped (the run states of §7.3, where completed reads as succeeded), with no path, title or count.

**A run that can produce a `draft`.** The creator is the requester of a `request` run or the administrator-named owner of a `schedule` run, and their `READ` is a term of the input (§6.2). Before applying, core re-decides `READ` for the creator over every source of the draft and suppresses the draft if any is denied; the run record says so. Enabling a scheduled `draft` plugin requires naming an owner who is an active user able to sign in.

### §7.2 A run, step by step

```mermaid
sequenceDiagram
  participant Sched as Scheduler loop (any replica)
  participant DB as MongoDB
  participant Core as Core run service
  participant Auth as PageAuthorizationService
  participant Plugin as AI plugin
  participant LLM as Core LLM client
  participant Prov as LLM provider
  participant Out as Core output applier

  Sched->>DB: claim one due run (state pending, runAt <= now)
  DB-->>Sched: run + lease
  Sched->>Core: execute(run)
  Core->>Auth: resolve the effective read scope (§6.2), per page
  Auth-->>Core: allowed page ids
  Core->>Core: build immutable input bundle (fenced text)
  Core->>Plugin: run(inputs, ctx)
  Plugin->>LLM: ctx.llm.complete({ tier, system, messages, maxTokens, schema })
  LLM->>DB: persist a reservation (§9)
  LLM->>Prov: HTTP request
  Prov-->>LLM: text + usage
  LLM->>DB: settle the reservation, whatever the outcome
  LLM-->>Plugin: structured result + usage
  Plugin-->>Core: outputs (declared kinds)
  Core->>Core: parse strictly against the output schema
  Core->>Auth: decide READ/EDIT for agent principal, per target
  Core->>Auth: re-check draft creator and report audience (§7.1, §10.2)
  Core->>Out: apply each output (one point: after run() returned)
  Out->>DB: write page / flag / proposal / draft / annotation
  Core->>DB: record run outcome, usage, output ids
```

The order is load-bearing. Inputs are resolved before the plugin runs and are immutable, so the plugin has no way to widen what it read, and the resolver can count pages against the per-run cap before a single token is spent. The LLM call goes through core's client and not the plugin's own HTTP, so the budget reservation and the usage accounting cannot be skipped. Outputs are parsed and re-decided for the agent principal, and for a draft creator or report audience (§7.1, §10.2), before anything is written: an output that names a page the run did not read is refused, not applied.

**One rule for a failed run.** Core applies outputs at exactly one point: after the plugin's `run()` returns, and after every output in the returned list has parsed and been re-authorized. A run that fails, is stopped by the stop switch, is reclaimed after a lost lease, or hits a budget cap before that point applies nothing. The tokens it spent are still recorded in the ledger (§9). Outputs are never applied one by one as they arrive, so a partial run cannot leave a half-applied output set; what a stopped or failed run keeps is its usage and its outcome, not its outputs.

### §7.3 The claim and the lease

Scheduling is one atomic MongoDB operation. A small poll loop in each api process runs every few seconds and claims at most one due run:

```text
findOneAndUpdate(
  { state: 'pending', runAt: { $lte: now } },
  { $set: { state: 'claimed', leaseOwner: <process id>, leaseExpiresAt: now + lease } },
  { sort: { runAt: 1 }, returnDocument: 'after' }
)
```

The lease is a constant strictly longer than the per-run time cap (§9), so a run that keeps to its cap is never reclaimed. A run is reclaimed when its process crashed or stalled past the lease; the stalled case is the double-run window described below. A claimed run whose lease expired is reclaimable by the same `findOneAndUpdate` with the claimed-and-expired predicate (`state: 'claimed', leaseExpiresAt: { $lt: now }`), which also increments `attempts`; a run past its attempt limit (default 2) moves to `failed` instead of being claimed again, so a reclaim loop cannot spend without bound. The poll interval and lease length are constants, and a process's id is a random value generated at start. There is no leader election, no heartbeat, no version fence and no replica admission. `REDIS_URL` is not required: scheduling uses MongoDB only, and the request rate limiter works without it.

**Idempotency is enforced by core, not assumed.** A second execution of the same run creates no second output. Reports and drafts are keyed by run and `slotKey`; the keys of the other output records belong to their slice's spec. A proposal's idempotency key derives from the run and `slotKey`; an external agent supplies its own.

**Page-backed outputs.** A report's path includes a component unique to the run (§5.1). Core creates a page only through a row that has reserved its path, inserted before the page is created, and a run creates at most one page for one `slotKey`. The row's `sources` always cover the input its page body was written from; the slice's spec defines how. Core never adopts a page that it cannot tie to the same run. A path occupied by anything else, including a draft path held by another person's draft, is a recorded failure of that output, never a silent success.

The one double-run window: if a process stalls longer than the lease while a run is still executing, another replica reclaims the run and executes it again. Its tokens are counted twice in the ledger, which is the conservative direction.

### §7.4 Coalescing, caps and the stop switch

- A schedule declares an interval and a key derived from it (for example `weekly:2026-W52`). If the process was down across several intervals, core creates one run for the most recent missed interval, not one per missed interval. The unique index on `(plugin, runKey)` makes a duplicate impossible. A `request` run's key is `request:<requesterId>:<clientNonce>`, so a double-submitted request coalesces on the same index.
- The per-day and per-month ceilings are enforced by reservation (§9), so concurrent claims and replicas cannot pass them together.
- Enablement, page scope, the stop switch and budget ceilings are read from the database, not from the per-process config cache (it reaches other replicas only over Redis, `packages/api/src/service/config.ts:383-392`), when a run is claimed, when inputs are resolved and before every LLM call.
- A per-plugin **stop switch** in the admin screen stops the plugin: no new run executes, and a running run is cancelled at its next LLM call boundary. By §7.2 such a run applies nothing; the run record keeps its usage and outcome.
- **Skipped runs.** The claim ignores nothing silently. A due run of a disabled or stopped plugin, or one with an invalid report anchor (§6.2), becomes `skipped`, a terminal state with a reason, so the queue never stalls. A plugin cannot be enabled for a trigger kind it did not declare.
- The manifest declares `maxDurationMs` and `maxAttempts`; core refuses a manifest whose `maxDurationMs` is not below the lease constant.

## §8 LLM provider configuration and client

### §8.1 Core admin config, no environment variable

The LLM provider is core admin configuration, not a plugin setting: a new section on the admin screen and a core config entry in the `crowi` namespace. It holds:

| Setting | Meaning |
| --- | --- |
| `provider` | `anthropic` or `openai-compatible` |
| `baseUrl` | the endpoint base; required for a self-hosted or gateway deployment, optional (provider default) otherwise |
| `apiKey` | the credential, stored as a `@sensitive` field and encrypted by the existing config crypto (`packages/api/src/models/config-sensitive.ts`) |
| `models` | one administrator-entered model name per capability tier (`small`, `standard`, `large`) |
| `prices` | optional administrator-entered input/output price per configured model, for cost budgets |
| `budgets` | per-run, per-day and per-month token and cost ceilings, read from the database (§7.4) |

No model name is hard-coded as a default. An administrator enters the model names; a tier without a model is unavailable and a plugin that needs it does not run. The key is decrypted only inside the core LLM client's request path and is never handed to plugin code, written to the run audit, or logged.

### §8.2 Sending wiki content to an LLM is a third-party disclosure

Whatever reaches the model leaves the Crowi deployment and goes to the configured provider. That is a disclosure, and it is an administrator's decision, made explicitly:

- **No AI plugin runs until an administrator configures a provider and enables that plugin.** A fresh install has no provider, no enabled plugin and no scheduled run.
- **The administrator chooses the page scope each plugin may read** (a list of path prefixes, stored per plugin). Matching is **segment-aware**, as everywhere else in Crowi: `/team` matches `/team` and `/team/...` but not `/teamwork`; a trailing slash means the portal and its descendants. The literal `path_prefix` of `GET /pages/list` (`packages/api-contract/src/schemas/page.ts:308-314`, a literal `^prefix` regex at `packages/api/src/models/page.ts:1690`) is not used here; the scope uses the segment rule of `segmentRegex` (`packages/api/src/service/page-access/anchor-resolver.ts:70-73`). A literal prefix would send `/teamwork` pages to a third-party provider because an administrator typed `/team`. The plugin's declared inputs and the agent principal's Role cannot widen the scope; the effective scope is the intersection (§6.2).
- **The screen states what is sent and where.** The admin section shows the provider, the base URL host, the model per tier, and the page scope, and says in plain words that page content in that scope is sent to that endpoint. Enabling a plugin shows the same summary for that plugin, and names the anchor bindings enabling will install (§6.2), including the report anchor and the audience its policy resolves to (§10.2).
- **Recorded search queries are sent too.** When query recording (§14) is on and a plugin declares search records as an input, the query text people typed — not page content, and not bounded by the page scope — is sent to the same provider and can appear in a report. The enable screen says so, in the same sentence as the page-scope statement.
- **A base URL setting lets an operator point at a self-hosted model**, so the content can stay inside their network. The base URL is a full URL the administrator enters; the client sends requests only to it, with a timeout, and does not follow redirects to another host.

### §8.3 Two adapters and a small interface

The client is one interface with two adapters:

```text
ctx.llm.complete({ tier, system, messages, maxTokens, schema })
  -> { text, structured?, usage: { inputTokens, outputTokens }, stopReason }
```

- **Anthropic adapter** — the Messages API.
- **OpenAI-compatible adapter** — the chat completions API, for OpenAI and any endpoint that speaks the same shape.

Both providers' current public documentation was checked on 2026-12-23 for token accounting and structured output; only what it confirms is described here:

| Concern | Anthropic Messages API | OpenAI-compatible chat API |
| --- | --- | --- |
| Token accounting | the response carries `usage.input_tokens` and `usage.output_tokens`, with separate cache fields (`cache_creation_input_tokens`, `cache_read_input_tokens`). `max_tokens` is a per-call limit; a response that makes more than one model call can report output tokens above it. | the response carries `usage.prompt_tokens`, `completion_tokens` and `total_tokens`, with detail fields such as cached and reasoning tokens. |
| Structured output | `output_config.format` with a JSON schema, and strict tool use. The documentation states that a response can end without conforming JSON (a refusal or a token limit) and that not every JSON Schema keyword is enforced. | `response_format` with a `json_schema` and `strict: true`, over a documented subset of JSON Schema. The documentation states that applications must still handle refusals, incomplete responses and API errors. |

Sources checked: the Anthropic Messages API and structured-output documentation, and the OpenAI Chat Completions API reference and Structured Outputs guide (all on 2026-12-23).

Two consequences follow for the client. First, budgets are counted from the `usage` fields of every response, summed across the run; a response that carries no usage stops the run rather than continuing unbudgeted. Second, provider-side structured output is an optimisation, not the boundary: core always validates the returned text against the output schema itself and rejects a non-conforming response, whatever the provider claims.

### §8.4 Admin screen

The admin section has three parts: provider and key (with the disclosure statement and the base URL), models and prices per tier, and a per-plugin row showing enabled, page scope, budgets and the stop switch. A plugin's own settings remain on the plugin's existing admin form (`packages/api/src/hono/handlers/admin/plugins.ts`).

Before enabling, the per-plugin row also states the segment-aware page scope, the anchor bindings enabling will install (§6.2), the audience the report or draft destination resolves to, and whether the enabler holds `MANAGE` on those anchors; enabling is refused, naming the anchor or scope, when the enabler does not. A plugin whose runs are skipped says why on the row (§7.4). For a `request` plugin the row names the surface a person may request from and the rate limit.

## §9 Budgets

A budget is set by the administrator and can only be tightened by a plugin's declaration. Every LLM call has a ledger row (run, plugin, call index, model, input tokens, output tokens, cost, time) written before the call and settled with its measured usage **whatever the outcome** — success, schema rejection, provider error or budget stop. Ceilings are computed from the ledger, not from completed runs, so repeated failures cannot spend without bound.

| Level | Counted | Enforced by |
| --- | --- | --- |
| per call | input and output tokens, cost | before the call the client persists a reservation of the prompt size plus `maxTokens` of output and refuses a call that does not fit the per-run, day or month budget; the response's measured usage settles it |
| per run | pages read, input and output tokens, cost, wall time, attempts | the input resolver stops before exceeding the page cap; the LLM client refuses a call that would exceed the token or cost cap; the run is abandoned at `maxDurationMs` and refused past `maxAttempts` |
| per day | tokens, cost | settled usage plus open reservations, every run, every outcome |
| per month | tokens, cost | same, over the calendar month |

A reservation checks the day and month ceilings of both the plugin and the install, and reserving is one atomic conditional update on the period's ledger total, which holds all of them, so concurrent runs cannot pass a cap together. A reservation left by a crashed process is never released and counts in full. A cap can still be passed by the amount a call's measured usage exceeds its reservation (the prompt size is an estimate, and a response that makes more than one model call can report output above `max_tokens`, §8.3); the excess is recorded and counts. When a run hits a cap it stops at that boundary, applies nothing (§7.2), and keeps its ledger rows and its outcome. Cost is computed from the administrator-entered price for the model actually used; when no price is entered for that model, cost budgets are reported as unavailable and the token caps apply.

Usage is recorded per run and shown on the admin screen as a per-plugin total for the current day and month, read from the ledger.

## §10 The six output kinds and the disclosure rule

### §10.1 The output kinds

Core owns six output kinds. A new feature must be expressible as one of them; a seventh is added only when a concrete feature cannot be expressed.

| Kind | What it is | What core applies | What it never does |
| --- | --- | --- | --- |
| **report** | a result page (a monthly health check, a documentation-gap report) | creates a new page as a child of the report anchor under the plugin's fixed report location, authored by the agent user, inheriting the report anchor's policy installed at enable time (§6.2) | edit an existing page; place the page outside the approved scope; give the page a wider audience than its sources |
| **flag** | a marker on a page ("possibly stale", "these two disagree") plus a reason | stores the marker and a separate reason object carrying its sources; a person can clear it | change the page body; show the reason to a reader who cannot `READ` every source |
| **proposal** | a mapping table, merge candidates or links | stores a proposal object plus a human-readable view; nothing happens until a person approves, and apply re-checks current state | apply anything before approval; trust a page's text as the payload |
| **draft** | a new page drafted from a conversation log, a reading order, or a source page | creates a `draft`-status page whose **creator is a person** — the requester for a `request` run, or an owner the administrator named for a scheduled plugin — so that person sees it and can publish it; its input and the re-check before writing follow §6.2 and §7.1; the agent is recorded as provenance (`editVia: 'agent'`) | publish it; edit an existing page; create a draft whose only reader is an account that cannot sign in |
| **notification text** | a meaning-of-change summary | stores the text in a per-recipient record beside an existing notification | change who receives the notification; put the text in the notification row or send it to a notifier driver |
| **annotation** | a glossary entry or explanation | stores it and renders it as an overlay at display time, with its sources | change the stored body; show it to a reader who cannot `READ` every source |

A `draft` is created as a person's own draft because a draft is visible only to its creator (`isDraftStatusHiddenFrom`, `packages/api/src/models/page-visibility.ts:200-204`): one created by the agent user could never be seen or published.

**Later slices.** For flags (slice 7), annotations and notification text (slice 9) and merge and link proposals (slice 8), the table above and §10.2 fix what each is, what it may never do and who is served. Each slice's spec defines its record format, unique keys and step-by-step procedure. Notification text is not in the first release of the runtime: it arrives with the page-change trigger, whose spec adds the notification input, and it is one record per recipient.

### §10.2 The disclosure rule: audience gating

An output can reveal a page its reader cannot `READ`, because the agent principal read more than the reader can. The rule Crowi can enforce is an **audience gate on the whole item**, not a filter over its text:

> **Source-bound disclosure.** Every output of an in-process run records the Page IDs it was derived from (`sources`). Core, never the plugin or the model, sets it: to the run's whole resolved input set (every Page whose body, path, title or metadata entered the bundle, including Pages seen only in a listing), or to a smaller input set that core itself passed to that LLM call. A plugin cannot narrow it, and messages a plugin composes never do. When the output is served, core resolves `READ` for the **reader** over every source (`decideMany`, `packages/api/src/service/page-authorization.ts:187`), whatever the source's lifecycle status. A reader who can `READ` every source is served the output. Any other reader is served **nothing derived from it**: the item is withheld, or replaced by a non-identifying reference that names no path, title or content.

The consequence: a flag or an annotation is withheld from a reader who cannot `READ` some page in its `sources`, even one its text never mentions. Core also refuses to apply an output that names a Page outside the run's input set.

**Lifecycle.** Deprecating or trashing a source does not hide an output from people who could read the source: the gate uses the lifecycle selector `any`, and a trashed page keeps the policy it had before (`docs/rfcs/0026-rbac.md:325`). While a source is in the middle of a rename or move, the outputs that list it are withheld until the move is done. A hard-deleted source can no longer be checked: the content of an attached output or proposal is withheld from everyone, administrators see that a source was deleted but not its name, and an open proposal expires.

**Why the whole item.** An output is free text, and "anything derived from an unreadable source" is not separable from model prose; Crowi has no content-level projection anywhere. Search drops the whole hit (`packages/api/src/hono/handlers/search.ts:211-252`) and `filterRecipients` drops the whole recipient (`packages/api/src/service/page-authorization.ts:192`). RFC-0026 §6 states the same for egress: a channel that cannot be authorized per recipient must suppress the content or emit only a non-identifying reference (`docs/rfcs/0026-rbac.md:240`).

**Page-backed outputs (report, draft) are ordinary pages.** Their body is served by `GET /pages`, revisions, the editor, MCP and the search index (`packages/api/src/hono/handlers/page.ts:709`, `packages/api/src/hono/handlers/revision.ts:263`, `packages/api/src/util/page-search-projection.ts:96`), with no per-reader projection over a body. For these the rule is an **audience invariant at creation**: the page's readers must be a subset of the readers of every source.

- A report inherits the policy that resolves for its reserved path (§6.2); there is no runtime policy synthesis, and core fixes the path before resolving input. Its audience is the set of users that policy admits at READ (bound users, current active members of bound Roles, and every active user if an administrator has since bound `everyone`), excluding the agent user. The `READ` of every user in that audience is a term of the input (§6.2), evaluated per user through `PageAuthorizationService.decideMany`, never by comparing bindings, so exact-user `none` and Role membership count as the evaluator sees them. Before applying, core repeats the check and suppresses the report if any audience member is denied; the run record says so. A report anchor that binds `linkClaimant` has an audience that cannot be enumerated: enabling refuses it and a run under it is skipped.
- A draft's creator can read its sources when it is written (§7.1). Publishing it is that person's own act with content they could read; the publish view shows the draft's sources they can still `READ` and says who will be able to read the published page.

The invariant holds at creation. A later change to a source's policy, or a membership change in a Role bound on the report anchor, does not retract existing pages; this is the accepted window, since both are deliberate actions by a manager or an administrator.

**Recorded queries are not Pages and are never `sources`.** Only a `report` can be derived from them (§5.1), and its anchor binds only administrators and the agent's own Role (§6.2), which keeps them within the administrator-only record list (§14). A report with no page sources is created under the anchor and is not suppressed.

**Attached outputs (flag, annotation, notification text) and the proposal view** are served next to a page, per reader, at display time. Their text is a separate object carrying `sources`; if a reader is denied any source, the marker or anchor may still render, but the text is not sent.

**Notification text is not fanned out.** `Notification.upsertByActivity` forwards every row to the notifier drivers at creation (`packages/api/src/models/notification.ts:153-158`), an egress that cannot be retracted. AI summary text therefore lives in its own record, one per recipient, never in the notification row, the notifier event, mail or Slack. Its read path re-authorizes the target and every source for that recipient each time the list is served. Existing rendering redacts only the target path (`packages/web/src/lib/notification-format.ts:23`), so a summary left in the row would be the content that survived.

**External agents** (§4.3) have no resolved input set. For their proposals and attached outputs, the declared `sources` list is what the gate is computed from; their page-backed outputs are ordinary pages outside this rule.

A proposal's content is served only to a reader who can `READ` every source and every affected Page, and its machine payload only as §11.2 says.

## §11 Proposals: propose, approve, apply

### §11.1 A first-class object plus a human-readable view

A proposal is a stored object with the exact machine payload and the expected state, not a page block: anyone who can edit a page could change a block after approval. Core renders the human-readable view from the object, so it always shows the payload that would run.

Like the RFC-0026 access-change plan (`packages/api/src/models/access-change-plan.ts:43`), it has an immutable payload with a digest, an expiry, an idempotency key and a compare-and-set state, including `stale` for a proposal whose expected state no longer holds. For every payload kind, the expected state covers every affected Page's ID, path and revision and everything that decides who can read the result: each Page's effective policy pointer and access generation, and for a move the destination parent and the policy strategy (`packages/api/src/service/page-access/move-preview.ts:53-65`, `:228-266`). A move that changes who can read a page says so in the view the person approves.

Payload kinds in v1 are **move** (the batch of §12), **merge** (candidate pairs, a target and the exact resulting body, not a body plan) and **link** (links between Pages, named by Page ID; core generates the markup, so no URL text comes from the model). Their formats belong to the slice's spec.

**A merge or link proposal never widens who can read.** At approval and again at apply, core refuses when someone who can `READ` the destination cannot `READ` a source page of the merged text, or the target of an added link; readers are enumerated as for a report audience (§10.2), and a destination that binds `linkClaimant` is refused. The LLM call that writes a merge body receives only the pages being merged: core builds that call's input, and slice 8's spec defines how.

**A merge payload's resulting body** may contain an external URL, image or embed, or a remotely rendered fence (§16), only when the identical one occurs in the body of one of the merged Pages at the bound revision. Core checks this when the proposal is stored and refuses the proposal otherwise; it does not silently strip, which would remove the merged Pages' own links on apply. The approval view renders exactly the stored body through `sanitizeWebHast`.

### §11.2 Approval

Approval is **web-session only**, as for access-change plans (`isWebSession` at `packages/api/src/hono/handlers/access-change-approval.ts:63`); a PAT or OAuth bearer cannot approve. Approving re-evaluates every affected Page for the approver under RFC-0026 at the level the operation itself requires, which is the level RFC-0026 §3 names — not a weaker one:

- **move**: `MANAGE` on the moved root and on every flattened policy anchor the move repoints, plus `EDIT` on the destination parent (`docs/rfcs/0026-rbac.md:108-109`; the same gates the core move preview applies, `packages/api/src/service/page-access/move-preview.ts:910`, `:1145`);
- **merge**: `MANAGE` on every merged Page and `EDIT` on the destination parent;
- **link**: `EDIT` on both Pages.

A person who cannot act on one affected Page, or cannot be shown the proposal (§10.2), cannot approve it. The machine payload is served only to a principal that satisfies these levels on every affected Page.

### §11.3 Apply

Apply runs as the approving person (§6.3) and re-checks all of the expected state, and the reader condition of §11.1, before writing anything. If any part differs, the whole apply is refused, nothing changes, the proposal becomes `stale`, and a new preview and approval are required. A move proposal executes as a batch move, and is undone as one (§12).

## §12 Batch move

A batch move applies a mapping table of pages to new paths. It is an ordinary API route, MCP tool and CLI command, built before the AI runtime so external agents can use it.

- **Request**: entries of `page_id` or `from_path` → `to_path`, with `include_descendants` and `create_redirect`. The first version accepts only moves that change no page's effective access. An entry that would change who can read or edit any page is refused in preview, and is made with the existing single-page move, where a person sees and confirms the change.
- **Preview** writes nothing. It expands the table against a snapshot, so the result does not depend on entry order (`a → b` with `b → c` is valid), and returns a digest with each entry's effects and conflicts. Cycles, swaps and overlapping parent/child entries are refused here.
- **Execute** re-plans and refuses the whole batch, with nothing changed, if anything differs from the preview.
- **Sealing**: every affected page is sealed before the first path write. A sealed page reads as non-existent and rejects writes until released, so readers do not see a half-moved tree. The seal is the RFC-0026 access-transition marker (`setPageAccessTransition`, `packages/api/src/service/page-access/page-transition.ts:388`); it hides a page as the `renaming` status (`STATUS_RENAMING`, `packages/api/src/models/page-visibility.ts:43`) does during a single rename. If the checked state no longer matches before the first path write, the execution is abandoned, the seals are released and nothing has changed.
- **Forward only**: after the first path write the batch only moves forward and is resumed after an interruption, never rolled back. No page may stay sealed with no way back: the implementation spec defines how the remaining pages of a batch that nobody resumes, or that one page blocks, become readable again.
- **Undo** is a separate batch started by a person, previewed and re-checked like any other, and like any other it changes no page's access. Core offers the reverse mapping of a finished batch to the person who ran it. A page edited since returns with its new content; a page moved elsewhere or trashed since is left where it is and named.

A standalone MongoDB has no multi-document transaction, so many pages cannot be moved atomically. There is no automatic revert. Because no accepted move changes access, a batch that stops partway leaves every page with the readers it had, whether the page is at its old path or its new one. A batch builds on the existing authorization operation, and each page's move is recorded as a `PageHistoryOperation` (`packages/api/src/models/page-history-operation.ts:15-52`); the batch records from which it resumes belong to the implementation spec. Each moved Page triggers the existing per-page collaboration invalidation (RFC-0017).

## §13 Primitives that ship first

Three primitives are useful with no AI runtime and are reachable by external agents through MCP and the CLI immediately: the subtree listing below, batch move (§12) and search-query recording (§14).

### §13.1 Recursive subtree listing without bodies

`GET /pages/list?path_prefix=` already lists viewer-visible pages under a literal prefix, 100 rows per request, lean rows with no body (`packages/api-contract/src/schemas/page.ts:308`). The work is discoverability and one new metadata field:

- expose `path_prefix` on the MCP `crowi_list_pages` tool (it is currently omitted, `packages/api/src/mcp/tools/page.ts:371`);
- add `crowi ls --recursive`, which appends the trailing slash before it lists (`/team` becomes `/team/`), because the literal prefix `/team` also admits `/teamwork`; the MCP tool description states the same rule and that sorting by path makes paging complete;
- add link direction (backlink count) to the row. The other fields are already there: the list row extends the page schema with `updatedAt` and the handler populates the last editor (`packages/api-contract/src/schemas/page.ts:181`, `:185`; `packages/api/src/hono/handlers/page.ts:938-939`; the lean projection excludes only `yjsState`, `packages/api/src/util/page-list-projection.ts:14`). No body is ever returned.

## §14 Search-query recording

- **Off until an administrator enables it.** A fresh install records nothing.
- **Where**: in the `GET /search` handler itself (`packages/api/src/hono/handlers/search.ts:136`), so web, MCP, CLI and other API clients pass one point; there is no separate record route.
- **What counts**: only the first page of an unfiltered search. From MCP, CLI and API clients, each such call counts. The web client marks typeahead and in-progress searches with a preview flag, and those are not recorded; a web search counts once it is confirmed with Enter or the person arrives at a results URL. The preview flag must be part of the web client's query key: today's key (`packages/web/src/lib/use-search.ts:33`) is shared by the typeahead and the results page, so a cached preview result would stand in for the confirmed request. Recording keystrokes would fill the list with partial words and typos, and the documentation-gap report is built on it.
- **Stored**: the query text (capped at 200 characters), its normalized form, the result count, the source (`mcp`, `cli`, `web`, `api`), the time and the expiry. **No user identity** (no user ID, token ID or IP address), and no bodies, snippets or page IDs.
- **A zero count is viewer-relative**: it means "nothing this searcher may see", not "the wiki has no such page". The gap report must not claim that no page exists.
- **Retention**: an administrator sets the period (default 90 days), enforced by a TTL index.
- **Read**: administrators only; no page-visible surface. This is a deliberate disclosure stated on the enable screen: query text is typed by a person and may quote a page the administrator cannot `READ`. §10.2 governs text derived from queries, and §8.2 their transfer to the LLM provider. Query text is **untrusted** and fenced like page content (§16).
- **Why**: zero-result queries tell operators what people looked for and did not find, and are the input to the documentation-gap report (slice 6). That dataset exists only in Crowi.

## §15 Audit, page history and provenance

### §15.1 Page history and `editVia`

Revisions gain an `'agent'` value in `editVia` (`packages/api/src/models/revision.ts:133`; `packages/api/src/util/page-response.ts:43`). Page history shows:

- an agent's own output (report, flag, annotation): the author is the agent user, labelled as agent-authored, with the plugin name; a draft's author is the person who owns the draft, with the agent and plugin recorded as provenance and `editVia: 'agent'` on the revision;
- an applied proposal: the author is the approving person, with provenance naming the plugin and the proposal ID;
- the change itself (a move, a link) follows the existing page history event kinds.

Per RFC-0026 §11, page history carries IDs and provenance only; Role names, membership identity and administrator audit stay on the administrator boundary.

### §15.2 The run audit

An append-only, administrator-only run log records, per run: the plugin, the trigger, the input IDs or query (never content), the output IDs and kinds, the usage, the approver (for an applied proposal), and the outcome. It follows the shape of `AuthorizationAuditEvent` (`packages/api/src/models/authorization-audit-event.ts:43`, `:165`): append-only, keyed by operation id, never handed to a plugin, with a retention period set by an administrator. It is not page history: the input list can reveal other pages' existence, so it stays administrator-side, and no plugin can read it.

## §16 Prompt injection and untrusted content

All page bodies, snippets, recorded queries and supplied external text are untrusted. The frame is the primary defense (§3.2); the prompt fence is a second layer, reused from RFC-0011 §10.7:

- Every piece of page content, and every recorded query, placed in a prompt is wrapped by the existing nonce fence (`wrapUntrusted`, `packages/api/src/mcp/result.ts:63`) with a fresh per-request nonce and a data-not-instructions notice.
- The system prompt states that inputs are data and that the model may only return one of the declared output kinds.
- The model has no tool calls of its own: the plugin returns text, core parses it against the output schema, and core applies it. An injected instruction cannot name a Crowi operation.
- Input scope is enforced by RFC-0026, so an injected "read another page" fails at the resolver.
- **Only administrator-authored text is trusted.** The site-wide wiki guidelines are an administrator text. A per-portal rule is **page content**: any portal editor can write it (§17), so it is fenced as untrusted data like any other page text. "A rule never authorizes a move" is enforced by the frame — a rule is text in a prompt, and the model has no move operation to call — not by the instruction.
- **Model-written text is neutralized before it is rendered.** The strict sanitizer allows any `http(s)` image URL (`packages/api-contract/src/html-sanitizer/url.ts:37`) and there is no `img-src` CSP (`packages/web/src/proxy.ts:56`; `packages/api/src/hono/middleware/security-headers.ts:17`), so a model-written markdown image is an exfiltration channel that fires with no click. A link-card embed `@[card](url)` likewise makes the server fetch the URL (`packages/api/src/renderer/core/link-card/index.ts:80`). Core therefore **strips or neutralizes** external URLs, images and embed tags before storing it, in every attached output and proposal view, whoever submits it, and in every report and draft a plugin creates; the only exception is the merge body rule (§11.1), which covers the fences below too. In the same text, a fence that makes a server fetch or render something remotely (`plantuml` today, `packages/plugin-renderer-plantuml/src/index.ts:100-107`) is stored as a plain code block and is not rendered. As a requirement on slice 6, a renderer plugin declares whether it does this, and one that declares nothing is treated as doing it; the nearest declaration today, `previewPolicy: 'server-render'`, promises no I/O for editor preview only (`packages/plugin-api/src/renderer.ts:68`). New surfaces (annotation overlay, flag reason, proposal view) render plain text or go through `sanitizeWebHast` (`packages/web/src/components/editor/render-mdast.ts:358`), never an unsanitized markdown path.
- An output that names a Page outside the run's resolved input set is refused (§10.2).

Residual risk: a model can still be persuaded to put a wrong statement into a report or a flag. Reports have a restricted audience (§10.2), flags are clearable by a person and proposals need human approval, so the damage is visible and reversible.

## §17 Per-portal rules

The wiki guidelines are one site-wide administrator text (`packages/api/src/util/wiki-guidelines.ts:8` (dev-2.1)). A per-portal rule is a later slice: a description of a portal's kinds, domains and layout inside the portal page, edited by whoever may edit the portal under RFC-0026, so the area's members own it. Because any portal editor can write it, it is **untrusted data** in a prompt, fenced like page content: it can never widen scope, reach the model's operations or authorize a move, which the frame guarantees, not the text. The site-wide guidelines remain the only trusted policy text. An AI reads the nearest portal rule first, then the site guidelines. Disclosure follows §10.2, the portal page being a source; the slice's spec defines the format.

## §18 Relationship to collaborative live editing

When an AI write lands on a page someone is editing, the page must not force that person to reload. The existing live-write merge does this for any external full-body write: `LiveWriter.writeLive` (`packages/collab/src/live-write.ts:227` (dev-2.1), called from `packages/api/src/hono/handlers/page.ts:984` (dev-2.1)) three-way merges the write into the live `Y.Text` and reports `saved`, `not-live`, `stale`, `conflict`, `save-conflict` or `applied-unsaved`.

An AI write changes an existing page, live or not, only through an applied proposal, using `writeLive` when someone is editing it. A draft is a new page and touches no existing one. A "proposal diff in the live document" is an extension of draft and proposal, not a seventh output kind. The merge does not by itself satisfy the no-unapproved-change promise; the output frame does (§10.1).

## §19 Data model

These are the records of slices 4 to 6; other records are defined by their slice's spec. All are new.

| Record | Fields | Unique keys and indexes |
| --- | --- | --- |
| provider configuration (core config) | the settings of §8.1 | — |
| plugin enablement and agent principal | plugin, enabled, stop switch, page scope, budgets, agent user and Role (§6.1), report root, named draft owner; the User carries an agent-principal marker | unique on plugin |
| run | plugin, trigger, `runKey`, state (`pending`, `claimed`, `completed`, `failed`, `stopped`, `skipped`) and its reason, `runAt`, lease owner and expiry, attempts, requester (request runs), input Page IDs (the source of `sources`), usage, output IDs | `(state, runAt)` for the claim; unique `(plugin, runKey)` |
| budget ledger | run, plugin, call index, model, reserved and measured tokens and cost (empty without a price), outcome (`open`, `ok`, `schema-rejected`, `provider-error`, `budget-stop`), time | `(plugin, time)` |
| budget period total | month; for the install and for each plugin, the month's and each day's settled usage plus open reservations | unique month; updated conditionally |
| run audit | the contents of §15.2 | keyed by operation id |
| report | run, `slotKey`, reserved path, page ID (empty until the page exists), `sources` | unique `(runId, slotKey)`; unique path |

`editVia` gains `'agent'` on the Revision (`packages/api/src/models/revision.ts:133`).

## §20 Security analysis and abuse cases

| Abuse case | Mitigation |
| --- | --- |
| An agent reads a Page outside its scope, directly or through prompt injection | input intersection; the plugin has no database handle (§6.2) |
| An agent uses broad rights (its level can be as high as `everyone`'s) | only core applies outputs; the one page write as the agent is a report under the report root (§6.2) |
| A model is steered by page content, a portal rule or a recorded query | untrusted fence, no tool calls, schema-bound outputs, human approval for proposals (§16) |
| An output reveals a Page to a reader who cannot `READ` it | the audience gate, with `sources` set by core; merge and link proposals never widen readers (§10.2, §11.1) |
| A requester uses an agent to read what they cannot | web session only; the requester's or draft creator's `READ` narrows the input; rate limit (§6.2, §7.1) |
| A model writes an image, link or fence that exfiltrates content | stripping, plain code blocks and sanitized rendering; the merge body rule (§11.1, §16) |
| The LLM key leaks | core `@sensitive` value, decrypted only in the client's request path (§8.1) |
| Wiki content or query text leaves the deployment without a decision | nothing runs until configured and enabled; the screen states what is sent (§8.2) |
| An SSRF through the base URL | administrator-set value only; no cross-host redirects (§8.2) |
| A runaway agent spends without limit | reservations against per-run, day and month caps, attempt limit, stop switch (§7.4, §9) |
| Duplicate runs across replicas | atomic claim, lease, core-keyed outputs (§7.3) |
| A proposal is changed after approval, or a policy change alters it | immutable payload with digest and bound policy state (§11.1) |
| A batch leaves an inconsistent tree | sealing and forward-only resume (§12) |
| Search recording exposes a person | off by default, no identity, retention, administrator read (§14) |
| Someone resets the agent's password, or changes its email address to receive the reset | reserved address and refused sign-in paths (§6.1) |
| A malicious plugin package | not contained; installing it is an operator's trust decision (§3.2) |
| Audit tampering | append-only, never handed to a plugin (§15.2) |
| An external agent misdeclares its sources or writes a derived page | not detectable by core; it acts with a person's own rights (§4.3) |

## §21 Operations and release

### §21.1 Release line

The target minor is not decided. Slices 1–3 (§23) are useful without the AI runtime and may ship in an earlier minor. The runtime's release line is recorded when the implementation specs are scheduled.

### §21.2 Mixed replicas and maintenance

A change that is only safe when every replica runs the same build is handled by an operator procedure, not a runtime mechanism. The procedure: stop every api replica, run the migration if one is needed, start the replicas again. The one window this leaves is an operator who starts a new build next to an old one. The RFC does not design heartbeats, fleet version checks or replica admission.

Scheduling is safe across replicas with no procedure: the atomic claim and the run-key idempotency (§7.3) do not depend on all replicas running the same build.

### §21.3 Enabling a plugin

1. An administrator configures the provider and budgets (§8.1) and reads the disclosure statement (§8.2). The install must be on model authority (§6.1).
2. An administrator enables the plugin and chooses its page scope and budgets. Core creates the agent user and Role (§6.1) and installs the bindings and, for `report`, the report anchor (§6.2); a scheduled `draft` plugin needs a named owner (§7.1).
3. The administrator starts a test run (§7.1) and checks its input, output and usage before the schedule starts.

## §22 Alternatives considered

| # | Alternative | Why rejected |
| --- | --- | --- |
| §22.1 | External agents only, no in-process runtime | the resident functions and search records need the runtime, and Crowi could not constrain input, principal or budget. The primitives still ship first. |
| §22.2 | A separate worker process | an extra deployment surface and claim and version-skew failure modes, with no better isolation |
| §22.3 | A proposal as a page block only | an editor could change the payload after approval |
| §22.4 | LLM configuration in a config-holder plugin | core config needs no extra install; it can be layered later |
| §22.5 | Redis lock or leader election | Redis is optional and fleet coordination is out of scale; one atomic claim is enough |
| §22.6 | Page-change triggers in v1 | needs a durable cross-replica hook and proven caps |
| §22.7 | Per-portal rules in admin config | only administrators could change them; an area's members own their rule |
| §22.8 | Direct body writes from a plugin | the no-unapproved-change promise could not be held |
| §22.9 | A seventh "live diff" output kind | it is a presentation of draft or proposal |
| §22.10 | Per-entry best-effort batch move | a partial move nobody approved; a caller previews a smaller batch |
| §22.11 | Automatic revert of a partly applied batch | §12 |

## §23 Phased implementation plan and slices

Slices 1–3 need no AI runtime and are usable through MCP and the CLI immediately. Each slice is useful alone.

| # | Slice | Useful alone because | Depends on |
| --- | --- | --- | --- |
| 1 | **Recursive subtree listing without bodies** (MCP `crowi_list_pages` gets `path_prefix`; `crowi ls --recursive`; link direction) | An external agent can survey a portal subtree today | — |
| 2 | **Batch move from a mapping table with preview** (API + MCP + CLI; refused whole on any change; sealed, forward-only execution; undo; only moves that change no page's access) | An external agent can execute a 56-page reorganization proposal with a preview | 1 (for building the mapping) |
| 3 | **Search-query recording** (inside `GET /search`; admin toggle, retention and admin read) | Operators see what people searched for and did not find | — |
| 4 | **LLM provider config + core LLM client + usage ledger** (admin UI, `@sensitive` key, tier→model map; no plugin yet) | Admin can configure an LLM and see spend; no behavior change until a plugin exists | — |
| 5 | **AI plugin registry + manifest + agent principal + run scheduler (`schedule`, `request` and the admin test run) + run audit** | A plugin can declare and be scheduled; a run is claimed, authorized, budgeted, audited | 4 |
| 6 | **`report` output kind → first end-to-end AI plugin: documentation-gap report from search misses**, with the renderer's remote-rendering declaration (§16) | Exercises the whole frame (schedule, input scope, LLM, budget, principal, report page, audit) with no approval machinery; uses the Crowi-only dataset; safe to run unattended | 3, 4, 5 |
| 7 | **`flag` and `draft` output kinds** | Stale-page flags and drafted pages | 5 |
| 8 | **Proposal model (propose/approve/apply) + move/merge/link payloads → portal gardener plugin (M-1)** | The flagship proposal plugin: survey (1), propose, approve, apply via batch move (2) | 1, 2, 5 |
| 9 | **`annotation` output kind; per-portal rules block; page-change trigger with the notification input and `notification text` output; collaborative diff output** | Glossary annotations, portal-local rules, meaning-of-change summaries; collab diff on top of the live-write merge of 2.1 | 5, 7, 8; live-write |

The first end-to-end AI plugin is the **documentation-gap report** (slice 6): a scheduled plugin that reads recorded zero-result queries and the subtree listing, and writes a `report` page under a fixed location (for example `/ai/reports/documentation-gaps/YYYY/MM/<run-id>`) naming what people searched for and did not find, with suggested pages to write. It needs no approval or destructive capability, uses data only Crowi has, and proves trigger, input, LLM, budget, principal and audit end to end. The **portal gardener (M-1)** is the first *proposal* plugin (slice 8).

### Testable invariants

- An AI plugin that declares `modelAccess` fails boot with an error naming the plugin and the field.
- An AI plugin context exposes no `model()`, no database and no LLM key.
- An AI plugin cannot be enabled on a legacy-authority install, or by an enabler who does not hold `MANAGE` on the anchors its bindings need.
- For every attached output and proposal view and every reader: it is served only to a reader who can `READ` every source at serve time, and any other reader is served no path, title or text derived from it, while the stored object stays intact.
- Core sets `sources` for every in-process output; no plugin or model value can narrow it.
- A plugin that declares the search-record input and any output but `report` is refused at boot; its report anchor accepts no Role and no non-administrator, and no report is written while a non-administrator can READ the destination.
- A scope narrowing, disable or stop saved on one replica takes effect on another, without Redis, at its next claim, input resolution or LLM call.
- A due run that cannot execute ends `skipped` with a reason, and later runs are claimed.
- A merge or link proposal is refused at approval and at apply when someone who can READ the destination cannot READ a source page of the merged text or the target of an added link.
- A reservation is persisted before every LLM call; concurrent runs cannot reserve past a day or month cap, and a crashed reservation counts in full.
- Enabling and running are refused while a policy anchor exists below the report root.
- Outside a merge body's verbatim copies, a model-written `plantuml` fence is stored as a plain code block and causes no server fetch.
- Trashing or deprecating a source hides no output from a reader who could read it; after a source is hard-deleted no one is served the content of an attached output or proposal that lists it.
- A token cannot request a run.
- At creation, every user the report anchor admits can READ every source of the report; a draft's creator can READ every source of the draft.
- A source to which one audience member has an exact-user `none` is absent from a report run's input. With recording on and an empty page input, the documentation-gap report is still created.
- Enabling a `report` plugin on a fresh install yields a report root whose policy has no `everyone` and no `linkClaimant` binding; an active user who is neither the enabler nor a member of a named Role cannot READ a report page or see it in list or search.
- After enabling, READ for the agent principal is allowed on a Page whose effective policy binds only `ai-agent:<plugin>: read`, and EDIT is allowed on the report root.
- Forgot-password, administrator reset and administrator email change for an agent principal mint no link and change nothing.
- A notification summary is absent from the notification row and from the notifier fan-out, and disappears for a recipient who loses `READ` on a source.
- A run's input never contains a Page that the requester (request run) or the named draft owner (scheduled draft plugin) cannot READ, and a draft whose creator cannot READ one of its sources is not created.
- A draft is visible to, and publishable by, the person who owns it.
- A proposal is not applied without a web-session approval; an apply whose expected state changed is refused whole, changes nothing and marks the proposal `stale`.
- An approver without `MANAGE` on a move's root and anchors, or `EDIT` on the destination parent, cannot approve.
- A batch move whose re-plan differs from its preview changes nothing; no path is written before every affected page is sealed; after the first path write an interrupted batch resumes forward and no path is rolled back.
- A batch move, completed, interrupted, closed by an administrator or undone, changes no page's readers; an entry that would is refused in preview.
- Undo never moves a page that has left the place the batch put it, and never discards an edit made since the batch.
- A second execution of the same run creates no second output; its tokens are counted twice in the ledger.
- An output whose path is occupied by a page core cannot tie to the same run is recorded as failed, and that page is neither adopted nor rewritten.
- A failed, stopped or reclaimed run's usage or open reservation appears in the ledger and counts against the day and month caps.
- A disabled plugin never executes; a stopped plugin stops at its next LLM call boundary and applies nothing.
- A fresh install has no provider configured, no enabled AI plugin and no scheduled run; search recording is off.
- With recording on, the first page of an unfiltered `GET /search` without the preview flag writes one row; a preview-flagged, filtered or later-page search writes none; no row carries a user, token or IP address.
- A model-written external URL, image or embed is absent from every stored attached output and proposal view, whoever submits it, and from every report and draft a plugin creates; a merge proposal whose body has one, or a remotely rendered fence, not present verbatim in a merged Page's bound revision is refused.
- No new environment variable is read by any part of the feature.

## §24 Decisions and open questions

### Decisions

| # | Question | Decision | Explained in |
| --- | --- | --- | --- |
| OQ-1 | Which principal does an agent act as? | a dedicated active agent user per plugin that cannot sign in, with its own Role; approved proposals apply as the approver | §6 |
| OQ-2 | Where does the LLM configuration live? | core admin config; two adapters | §8 |
| OQ-3 | What is a proposal? | a first-class object with a rendered view | §11.1 |
| OQ-4 | Where do per-portal rules live? | in the portal page, untrusted | §17 |
| OQ-5 | Which triggers are enabled in v1? | `request` and `schedule` | §7.1 |
| OQ-6 | How does a batch move execute? | preview, refuse on any change, seal, forward only | §12 |
| OQ-7 | How is a batch move undone? | a separate re-checked batch started by a person | §12 |
| OQ-8 | Which plugin ships first? | the documentation-gap report | §23 |
| OQ-9 | How is search recording kept private? | off by default, no identity, administrator read | §14 |
| OQ-10 | What is the prompt-injection boundary? | the output frame, with fenced input | §16 |
| OQ-11 | How do agent edits appear in history? | by agent, owner or approver, with provenance | §15.1 |
| OQ-12 | Who sees the run audit? | administrators only | §15.2 |
| OQ-13 | Does this RFC commit to the runtime? | it designs the whole frame; the primitives split into specs first | §23 |
| — | Where does an agent run? | in the api process as a plugin; runs claimed atomically | §4, §7.3 |
| — | What does the frame contain? | a well-behaved plugin and a manipulated model, not a malicious package | §3.2 |
| — | Is sending content to the provider a disclosure? | yes, decided by an administrator | §8.2 |
| — | Who is served an output? | readers of every source; core sets `sources` in-process | §10.2 |
| — | What do external agents share? | proposals, attached outputs and primitives; their pages are ordinary pages | §4.3 |

### Residual open questions

- **Target minor for the runtime** — not decided (§21.1).
- **Price source for cost budgets** — administrators enter per-model prices; whether a later release ships a price table is left to the implementation spec.
- **Run audit retention** — the default period is left to the implementation spec.

## Appendix A: Material entries

The evidence base for this design, condensed. Entries are observations, not decisions.

### M-1: An agent that keeps a portal's page tree organized

A team dogfooding Crowi reported (2026-12-10) that one project area had grown 82 pages directly under date paths (`<area>/YYYY/MM/DD/<title>`): discussions, meeting notes, release drafts, investigations, operations notes and dated "(final)" specifications mixed together, so the pages describing the current state were lost. An agent running through the CLI and MCP surveyed 306 pages below the portal by path, update time and last editor without reading bodies, sorted them into kinds, and wrote a reorganization proposal: a rule splitting flow (dated, not rewritten) from stock (no date, rewritten in place), a mapping table of 56 current→new paths, and the decisions wanted. After approval it would move pages with redirects, leave older pages where they are and write the rule on the portal. The gaps it exposed are the batch move with preview and undo, machine-readable per-portal rules, the propose/approve/apply mechanism, and running without being asked.

### M-2: Ideas for a wiki that maintains itself

A list of candidate functions, each expressible as a combination of the five declarations and the six output kinds: staleness detection (schedule, listing and views, flag), contradiction detection (schedule or page change, bodies, flag and report), duplicate/merge proposals and orphan discovery (proposal and report), a monthly knowledge health check (report), documentation-gap detection from search misses (report — the strongest Crowi-only case), approval and AI-written-ratio display (proposal and flag), meaning-of-change notifications (notification text), reading-order suggestions (draft), glossary annotations (annotation), related-page suggestions while editing (proposal), and conversation-log pages (draft). No function in the list needs a seventh output kind.

### M-3: AI writes colliding with collaborative editing

A team reported (2026-12-11) that when an AI wrote a page through the CLI or MCP while a person had it open in collaborative editing, the server dropped the person's connection and asked them to reload; a save failure after the reconnect was fixed on main (f73a4ab62), but the reload remained. The fix is to enter AI writes as changes applied to the live document by the existing live-write merge (`packages/collab/src/live-write.ts:227` (dev-2.1)) so the change flows into the editor without a reload. This is an extension of draft and proposal, not a new output kind (§18).

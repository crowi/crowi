# RFC-0029: AI plugins

- **Status**: Draft (collecting material)
- **Created**: 2026-12-10
- **Related**:
  - RFC-0011 (Crowi MCP) — the tool surface an agent outside Crowi uses today, and the untrusted-output fence.
  - RFC-0012 (Crowi CLI) — the command surface the first material's agent drove.
  - RFC-0022 (OAuth integration for external MCP connectors) — how an external agent obtains a scoped credential.
  - RFC-0026 (Page role-based access control) — every page decision is made for a principal; there is no administrator page-content bypass, so an agent acts with exactly the rights of the principal it runs as.
  - The 2.1 wiki guidelines (`GET /wiki-guidelines`, `PUT /admin/wiki-guidelines`, MCP `crowi_get_wiki_guidelines`) — the one place today where administrators tell an AI how pages are organized. §4 relates it to this RFC.

## §0 Summary

An AI plugin is a way to add an AI agent that works inside a Crowi wiki: it watches some part of the wiki, decides that something should change, and either proposes the change to people or carries out a change people have approved.

This RFC is a Draft that collects material before it proposes a design. Teams that run Crowi day to day send feedback about AI agent features; each piece of feedback is recorded in §3 as a numbered material entry, with what the agent did, what it needed from Crowi, and how that compares with what Crowi has today. §5 holds the shape that the material so far suggests, and §6 the questions it leaves open. The release line and timing are not decided.

## §1 Motivation

Agents already work on Crowi wikis from the outside: a person runs an AI client with the Crowi MCP server or the CLI, and the agent reads and writes pages with that person's credential. That works for a task the person asks for in the moment. It does not cover work nobody asks for in the moment but that a wiki needs continuously, such as keeping a page tree in order as it grows. The feedback recorded here comes from that gap: teams found that an agent can do such upkeep well when it follows a careful procedure, and that the procedure needs a few things Crowi does not yet provide.

## §2 Current state

What exists today, as the baseline every material entry is compared against. Facts are from `main` unless marked 2.1 (`dev-2.1`).

- **Agent access.** The MCP server exposes page tools (`crowi_get_page`, `crowi_list_pages`, `crowi_list_child_pages`, `crowi_search_pages`, `crowi_create_page`, `crowi_update_page`, `crowi_rename_page`, `crowi_delete_page`, history and revert tools, access-change proposal tools, and others). The CLI covers the same operations. Both act as the user whose token they hold.
- **Plugins.** The plugin SDK registers drivers for auth, mail, notifier, search and storage (`packages/plugin-api/src/registries/`). There is no registry for an agent, and no plugin runs on a schedule or reacts to page events on its own initiative.
- **Recursive listing.** `GET /pages/list?path_prefix=` lists the viewer-visible pages whose path starts with a prefix, paginated at up to 100 rows; only the portal row carries a rendered body. `GET /pages/children` returns the child segments of one path up to a depth (the sidebar tree, what `crowi ls` walks).
- **Moving pages.** `PUT /pages` renames one page, optionally with `include_descendants` and `create_redirect`. `POST /pages/move-preview` reports what a move would do before it runs. There is no request that takes a table of many unrelated moves, and no single operation that undoes a past move.
- **Organization rules (2.1).** The wiki guidelines are one site-wide text, up to 8,000 characters, stored in the `crowi` config namespace (`app:wikiGuidelines`). Administrators edit it on an admin screen; when unset, a built-in default applies. It is handed to MCP clients in the `initialize` instructions and through `crowi_get_wiki_guidelines`, framed as a policy that covers page names and locations only and never asks the AI to do anything the user did not request. The built-in default already describes stock pages (kept current, stable path, updated in place) and flow pages (dated, `/.../YYYY/MM/DD/title`).
- **Authorization.** Under the RFC-0026 model every create, edit and move is decided for the acting principal against the nearest policy. Administrators have no page-content bypass; they can change policies.

## §3 Material

Each entry records one piece of feedback as received, then compares it with §2. Entries are not decisions.

### M-1: An agent that keeps a portal's page tree organized

**Source.** A team dogfooding Crowi, 2026-12-10. One project area had grown 82 pages directly under date paths (`<area>/YYYY/MM/DD/<title>`): requirement discussions, meeting notes, release drafts, investigations, operations notes and "(final)" specifications mixed together, so the pages describing the current state were lost among the discussions. An agent running through the CLI and MCP produced a reorganization proposal for the area.

**What the agent did.**

1. Survey: walked the portal recursively with the CLI and collected path, last update time and last editor for every page below it (306 pages). It did not read bodies; it classified pages by path and title alone.
2. Classify: counted pages per level, separated the parts that were already orderly from the part that was not (the date level), and sorted the disorderly pages into kinds (requirements discussion, meeting or review, investigation, release draft, operations, idea or backlog, QA).
3. Choose a rule: split the content into flow and stock. Flow records what happened on a day and is not rewritten (`<area>/<kind>/YYYY/MM/DD/<title>`). Stock describes only the current state, has no date, and is rewritten when things change (`<area>/<domain>/<page>`), with history kept in revisions and in flow pages. It borrowed this rule from another project's portal in the same wiki, and added that a dated "(final)" specification page is not created: what was decided goes into the stock page.
4. Write a proposal page: the reason, the kinds and counts found, the rule (a hierarchy diagram plus rules), the decisions wanted (each with a recommendation), and a table of "current path → new path" for 56 pages. It also found pages whose names contained `/` and had split into unintended levels, and put their renames in the table. The page asked members to approve.
5. After approval (not yet run in this case): move each page with a redirect left at the old path; leave pages older than a cut-off date where they are and note on the portal that earlier pages follow the old layout; write the rule on the portal so later pages follow it.

**The feature it suggests.**

- An agent per portal (or space) that looks at the page tree periodically.
- Inputs: path, title, update time, editor and link direction; bodies only when needed. Signals: a date level that keeps growing, pages of one kind scattered across places, names that mark stock content ("final", "latest") sitting under a date, `/` in a page name creating unintended levels.
- Output: never moves anything on its own. It creates a proposal page (reason, rule, mapping table, decisions wanted) and asks members to approve. Once approved, it moves pages with redirects and writes the rule on the portal.
- Later page creation uses the portal's rule: suggest where a new page belongs, and warn when one is being created somewhere the rule does not expect.
- Safe defaults: never discard a person's edit, show the mapping table before moving, leave redirects, leave old pages where they are.

**Needs compared with today.**

| Need from the feedback | Today (§2) | Gap |
| --- | --- | --- |
| List everything under a portal recursively without bodies | `GET /pages/list?path_prefix=` does this, 100 rows per request; the CLI walk used `children` level by level instead | Mostly closed. The CLI reaches it only as `crowi recent --prefix` (a recent-changes view), which an agent looking for "the whole subtree" does not find; the MCP `crowi_list_pages` tool omits `path_prefix`. Link direction per page is not in the listing. |
| Move many pages from a mapping table, with preview and undo | Single-page or single-subtree move with preview and redirect | Open: no batch request over unrelated paths, no all-or-nothing preview of the batch, no undo of a past move. |
| Rules a machine can read, per portal | One site-wide prose text (wiki guidelines) | Open: no per-portal scope, no structured form. See §4. |
| Approval before changes | Nothing specific; the agent wrote an ordinary page and waited | Open: no notion of a proposal that members approve and that the agent can then execute. RFC-0026 access-change plans are a precedent for propose → approve → apply, limited to access changes. |
| Running without being asked each time | Agents run only when a person starts them | Open: see §5. |

## §4 Relationship to the wiki guidelines

The wiki guidelines and M-1 address the same subject, where pages belong, from opposite directions.

- The guidelines are passive and site-wide. An AI that is already creating or renaming a page reads them to pick a path. They never ask the AI to act on its own, by design.
- M-1 is active and per portal. The agent inspects an existing tree, proposes a rule for that portal, and after approval enforces it on past and future pages.

The rule M-1 arrived at (flow versus stock, no dated final specifications) is the same rule the built-in default guidelines already state for the whole site. That suggests the guidelines are the right home for the general rule, and that what M-1 adds is the per-portal refinement: which kinds of flow a portal has, which stock domains it has, and from which date the layout applies.

Directions to weigh, not yet chosen:

- **Rules on the portal page.** A portal page carries its own rule in a structured block (frontmatter or a fenced block). The site-wide guidelines stay the default and tell an AI to look for the nearest portal rule first. Per-portal rules then move with the portal and are edited by whoever may edit the portal, under RFC-0026.
- **Path-scoped guidelines.** The admin-edited guidelines grow entries keyed by path prefix. Rules stay in one admin-controlled place, but only administrators can change them, which does not match M-1's flow where members approve a rule for their own area.

Either way, the guidelines' framing stays: a rule describes names and locations, and reading a rule never by itself authorizes an agent to move pages. Moving needs the approval described in §5.

## §5 Emerging shape

What the material so far points to. These are working assumptions to test against later material, not commitments.

- **Propose, approve, apply** is the core pattern. An agent's output is a proposal that people can read on the wiki, with a machine-readable payload (for M-1, the mapping table) that the agent executes only after approval. Execution re-checks the payload against the current tree and refuses entries that changed since the proposal.
- **An agent acts as a principal.** It never bypasses RFC-0026. Whether it acts as the approving user, as a dedicated service principal with its own Role, or as the user who installed it is open (§6).
- **Work is bounded by safe defaults** that the plugin cannot turn off: no deletion of a person's content, redirects on every move, a visible preview before any batch change.
- **Crowi supplies primitives, the plugin supplies judgment.** Primitives like the subtree listing, a batch move with preview and undo, and structured portal rules are useful to any agent, including ones run from outside through MCP. The judgment (what is disorderly, what the rule should be) belongs to the agent.

## §6 Open questions

- OQ-1: Where does an agent run: inside the Crowi process as a plugin with a new registry, as an external process that holds a credential and talks MCP, or both with the same contract?
- OQ-2: Which principal does an agent act as, and who may grant it rights? How is its work shown in page history and audit so people can tell agent edits from human ones?
- OQ-3: What triggers an agent: a schedule, page events, an explicit request on a portal, or all three? What bounds its cost per run?
- OQ-4: What is a proposal in the data model: an ordinary page with a structured block, or a first-class object like an access-change plan? Who may approve, and how does approval relate to RFC-0026 levels on the affected pages?
- OQ-5: Where do per-portal rules live (§4), and what is their schema?
- OQ-6: Batch move semantics: all-or-nothing or per-entry, how undo works once other edits have landed on moved pages, and how a batch interacts with collaborative editing in progress.
- OQ-7: Which primitives are worth shipping on their own, before any agent runtime exists, because external agents can use them through MCP and the CLI today?

## §7 Next steps

Further feedback is added to §3 as M-2, M-3 and so on, and §2, §5 and §6 are updated as it changes the picture. When the material converges on a shape, this RFC moves from collecting material to proposing a design, and the primitives that stand on their own (OQ-7) can be split into specs ahead of the agent runtime.

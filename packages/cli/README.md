# @crowi/cli

End-user command-line interface for [Crowi 2.0](https://crowi.wiki). The
`crowi` binary talks to a Crowi server over HTTP using OAuth (RFC-0010 /
RFC-0012), so you can read, write, search, and edit your wiki from the
terminal.

> Status: in development. This package is the end-user CLI and is distinct
> from `@crowi/admin-cli` (`crowi-admin`), which is the operator-side tool
> that talks directly to MongoDB.

## Install

```bash
npm install -g @crowi/cli
```

## Authentication

`crowi` is a public OAuth client and uses PKCE — no client secret. Tokens are
stored as plain JSON at `~/.config/crowi/contexts.json` (honouring
`$XDG_CONFIG_HOME`), written with file mode `0600`.

There are three login flows:

```bash
# 1. browser authorization-code + PKCE over an ephemeral loopback redirect
#    (the default — opens your system browser)
crowi login https://wiki.example.com

# 2. device authorization grant for headless / SSH sessions (also chosen
#    automatically when no browser is detectable)
crowi login --device https://wiki.example.com

# 3. store a pre-issued personal access token directly (no OAuth round-trip)
crowi login --token <pat> https://wiki.example.com
```

The default scope is `pages:read pages:write`, which covers reading, writing,
renaming, deleting, and watching pages plus `whoami`. Pass `--scope
'<space list>'` to request more — the Phase 2 commands need their own scopes:

| Commands | Scope to add at login |
| --- | --- |
| `comment` (list/add/delete) | `comments:read comments:write` |
| `attach` (list/add/download) | `attachments:read attachments:write` |
| `bookmark` (get/list/add/remove) | `bookmarks:read bookmarks:write` |
| `watch` (get/set) | none — rides the default `pages:*` |
| `feed` (list/show/read/preview/create/edit/delete/schema) | `feeds:read feeds:write` (`read` / `preview` also need `pages:read`) |

`--scope` is validated against the server's issuable catalog before any request
leaves your machine, so a typo or a reserved `admin:*` scope fails fast.

If you run a command whose scope your token does not carry, the request still
reaches the server and comes back `403 INSUFFICIENT_SCOPE`; the CLI turns that
into an actionable hint and exits non-zero (code `3`):

```console
$ crowi comment add /onboarding -m "looks good"
crowi: your token lacks the required scope — re-login granting it: `crowi login --scope "comments:write"`
```

`--scope` **replaces** the default set, so include `pages:read pages:write` if
you still want the page commands — or request the umbrella `read write`, which
the server expands to every issuable `*:read` / `*:write`:

```bash
crowi login https://wiki.example.com --scope "pages:read pages:write comments:read comments:write"
crowi login https://wiki.example.com --scope "read write"   # everything issuable
```

See [Errors & exit codes](#errors--exit-codes) for the full exit-code table.

## Global flags

| Flag | Description |
| --- | --- |
| `-p, --profile <alias>` | use a stored profile by alias |
| `--url <baseUrl>` | target a server ad-hoc (overrides the profile endpoint) |
| `--token <accessToken>` | use a bearer token directly (e.g. a PAT) |
| `--json` | emit machine-readable JSON instead of human output |
| `-q, --quiet` | suppress progress output on stderr |

## Profiles

Multiple servers / accounts are supported via named profiles. The active
profile is resolved from `--url`/`--token`, then `--profile` /
`$CROWI_PROFILE`, then the stored current profile.

`-p, --profile <alias>` works either before or after the command name on
every command (`crowi login <url> --profile work` and `crowi --profile work
login <url>` both work); once it's after the command name it also works
either before or after a positional argument like `<url>` (`crowi login
--profile work <url>` too — `--profile` isn't tied to the argument
position). When given on both sides of the command name, the command-side
value wins. Switch the current profile (the default used when `--profile`
is omitted) with `crowi profiles use <alias>`:

```bash
crowi login --profile work https://wiki.example.com
crowi profiles use work
crowi search "release notes"   # runs against work, no --profile needed
```

An unknown alias leaves the config untouched and exits `4` (`no such
profile: <alias>`, see [Errors & exit codes](#errors--exit-codes)).

## Commands

Auth / lifecycle: `login`, `logout`, `whoami`, `profiles`. Read: `search`,
`get` (alias `cat`), `toc`, `section`, `diff`, `ls`, `recent`, `guidelines`. Write: `create`, `edit`, `update`, `mv`, `rm`, `batch-move`.
Phase 2 (need extra scopes): `comment`, `attach`, `bookmark`, `watch`, `open`. Saved feeds: `feed`.

### The wiki's page-organization guidelines (`guidelines`)

`crowi guidelines [--json]` prints the page-organization policy the wiki's administrators set (where and under what names pages are created), as the Markdown text itself. `--json` emits `{ guidelines, source }`, where `source` is `default` while the administrators have not edited it and `custom` once they have. Requires `pages:read`. A server too old to have the endpoint answers `404`, which exits `4`.

### Comparing a page with a file (`diff`)

`crowi diff <path-or-id> --file <file> [--json]` compares the page's latest body with a local file. Differences in the number of trailing newlines are ignored; everything else (trailing spaces, CRLF vs LF) counts. It prints nothing and exits `0` when they match, and prints a unified diff to stdout and exits `1` when they differ (stderr gets `crowi: page and file differ`). `--json` emits `{ identical, path, pageId, revisionId, file, diff }`. A missing page exits `4`, an unreadable file `6`. Requires `pages:read`. `crowi get` writes the body as stored, so a file saved with `crowi get <path> > file` compares equal.

### Recently updated pages (`recent`)

`crowi recent [--prefix <path>] [--limit N] [--offset N] [--json]` lists the pages you can read, most recently updated first, as a flat list. It needs no search query and no search plugin, and requires the `pages:read` scope. Each row is a page's current state (a page updated several times is one row), not an update event, and the columns are `path`, `updatedAt` (UTC), `lastUpdateUser` (the last updater, not the creator) and `_id`.

```bash
crowi recent
crowi recent --limit 20 --json
crowi recent --prefix /team/ --limit 20 --offset 20
crowi recent --prefix /team --format table
crowi recent --template '{{path}}\t{{updatedAt}}\t{{lastUpdateUser.username}}\t{{_id}}'
```

- `--limit` is 1-100 (default 50) and `--offset` is 0-2147483647 (default 0); both take plain decimal digits only. Invalid values fail with exit `6` before anything is sent.
- `--prefix` is a literal, case-sensitive prefix of the stored path. `/team` matches `/team`, `/team/` and `/teamwork`; `/team/` matches `/team/` and everything under it but not `/team`. A missing leading `/` is added, and `--prefix /` is the same as no prefix. An empty `--prefix` is rejected.
- The list is live. Paging with `--offset` can repeat or skip pages that were updated between calls, and pages with the same update time have no defined order. There is no cursor and no automatic walk over all pages.
- `--json` prints the whole server response unchanged. `--format template` without `--template` renders the same four fields from the raw page, so `lastUpdateUser` is a JSON object there; use `{{lastUpdateUser.username}}` for the name.
- `--prefix` needs a server that supports `path_prefix`. The CLI checks that the response confirms the prefix and otherwise exits `7` with `server did not confirm literal prefix filtering; upgrade Crowi and retry`, writing nothing to stdout. Without `--prefix` (or with `--prefix /`) the command works against older servers.

### Artifact pages (RFC-0020)

`create` / `update` accept `--type <markdown|artifact>` to declare a page's kind for that write. Omit it and the server keeps its default (markdown on create, the page's current kind on update) — the kind is never inferred from a file extension or from the body itself. An `artifact` body must be a single self-contained HTML document: no external script/stylesheet/image/module references, no relative resource paths — embed any binary asset as a `data:` URI. Links to other wiki pages are the exception: an HTML `a` / `area` `href` may be a page path relative to the artifact's own page (`/team/guide`, `./guide`, `../guide#section`, `guide`), and a literal `%` in a page name is written `%25` in the `href` (`100%25done` for the page `100%done`; `100%done` is rejected). `edit` works on an artifact page exactly like a markdown one (it opens an `.html` temp file instead of `.md`, and never changes the page's kind on save). A page path cannot carry a query (`/guide?edit=1`), and an absolute link to a reserved route (`/admin`, `/logout`, API or delivery paths, a bare page ID, or the full-origin `<wiki origin>/<page id>` form) is rejected on save; a relative link is checked by the parent when it is clicked. Use `#id`, not `#` or `#a?b`, for a same-document link. External URLs (`https:`, `mailto:`, `tel:`, protocol-relative `//host/...`) cannot be links: remove the `href` and keep the address as body text; rewrite a full or protocol-relative URL for this wiki as a page path such as `/team/guide`, never `//example.com/guide` as `/example.com/guide`. External stylesheets are not allowed except Google Fonts stylesheets when the wiki administrator has enabled web fonts; otherwise, Google Fonts references are rejected with FONT_REFERENCE_FORBIDDEN.

A rejected artifact write exits `6` (see below) and prints the server's fixed message with the rule identifier / reason, a `[diagnostic: CODE]` for link and resource problems, and (when the rule names one) `target`, all on stderr even with `--json` or `--quiet`. `target` is an element or attribute name, not a unique position, and the output never contains the rejected value. If restoring an artifact revision is rejected, retrieve that revision's body (`crowi get <path> --revision <id>` or MCP `crowi_get_revision`), fix the reported HTML issues, retrieve the current revision ID (`revisionId` from `crowi get <path> --json`, or MCP `crowi_get_page`), and save the corrected body with `update` / `crowi_update_page` passing that current revision ID; the past revision's ID returns 409.

### Embedding HTML in a page (`attach add --artifact`)

`attach add --artifact` uploads an HTML file as an artifact that can be shown inside a page's Markdown. The file can be a fragment or a complete document, and is checked with the same rules as an artifact page (no external references, among others), with a limit of 256 KiB or the server's artifact size limit when that is smaller.

```console
$ crowi attach add /team/design button.html --artifact
Uploaded button.html to /team/design.
[button.html](/api/attachments/65f0c0ffee0000000000abcd#crowi-artifact)
```

Paste the printed line into the page body as its own paragraph (for example with `crowi edit` or `crowi update`). The link text becomes the title of the frame. A file that breaks a rule is rejected with exit code `6`, naming the rule id, the reason and the offending target.

## Output formats & scripting

`search`, `ls` and `recent` accept `--format` and `--template` so their output can be
shaped for piping:

| Flag | Effect |
| --- | --- |
| `--json` (global) | dump the full raw response as JSON |
| `--format human` | default human rendering (one readable row per record) |
| `--format table` | aligned columns with a header row |
| `--format template` | one templated line per record |
| `--template '<tpl>'` | implies template mode; `{{field}}` placeholders per record |

The template language is intentionally tiny: `{{path}}` is replaced by the
record's `path`; dotted paths walk nested objects (`{{page.path}}`); missing
fields render empty; `\t` / `\n` in the template expand to a tab / newline. So:

```bash
# tab-separated path + score, one hit per line
crowi search "release notes" --template '{{path}}\t{{score}}'
```

`get` reads a page reference from stdin when given `-`, so search output can
feed straight into a fetch:

```bash
crowi search onboarding --template '{{path}}' | head -1 | crowi get - > onboarding.md
```

`toc` and `section` read a long markdown page piece by piece. `crowi toc <path-or-id>` prints one line per heading, `<anchorId><TAB>#… <text>` (`cut -f1` gives the anchorId; the number of `#` is the depth), and `crowi section <path-or-id> <anchorId>` prints just that section: the heading and everything under it up to the next heading of the same or a higher level. Both take `--revision <id>`, accept `-` to read the page reference from stdin, and need `pages:read`. `--json` adds the page and revision ids. They refuse an artifact (HTML) page with exit `6`, and `section` exits `4` for an anchor the page does not have. The MCP tools `crowi_get_toc` and `crowi_get_section` do the same.

```bash
crowi toc /specs/big-spec
crowi section /specs/big-spec rollout-plan
```

## Shell completion

`crowi completion <bash|zsh|fish>` prints a completion script generated from
the live command tree (so it never drifts from the registered commands):

```bash
# bash
eval "$(crowi completion bash)"
# zsh
crowi completion zsh > "${fpath[1]}/_crowi"
# fish
crowi completion fish > ~/.config/fish/completions/crowi.fish
```

## Server compatibility (version skew & capabilities)

Crowi is self-hosted, so the `crowi` binary and the server it talks to can be
on different versions. The CLI reads the public `GET /api/app/info` signal
(`version` / `apiVersion` / `capabilities`) and caches it on the profile for a
few minutes.

The policy is **warn-only — the CLI never refuses a command over a version or
capability mismatch**:

- Requests are validated against the bundled request contracts (the "v2 floor")
  before they are sent, but responses are parsed leniently, so extra or missing
  fields from a newer / older server do not break a command.
- If the server's API surface differs from the one this CLI targets, a one-line
  skew note is printed to stderr and the command continues.
- A command whose feature the server does not advertise (e.g. `search` when no
  search backend is configured) prints a clear "not available on this server"
  message instead of surfacing a raw error.
- An older server that predates capability reporting (no `version` /
  `capabilities` fields) is treated as the always-on baseline with skew warnings
  suppressed, so it keeps working silently.

All of these notes go to stderr, so `--json` stdout stays clean for scripts.

The one exception to "never refuses" is a filter the server cannot be shown to have applied: `crowi recent --prefix` fails with exit `7` rather than print a list that may not be filtered.

## Errors & exit codes

Errors print as `crowi: <message>` on stderr and set a non-zero exit code, so
scripts can branch on the failure class. The message is mapped from the API
error envelope (`error.code` / `error.message`); a few cases get a friendlier,
actionable hint (e.g. an insufficient scope tells you exactly which `--scope`
to re-login with, and a `409` edit conflict tells you to re-run with `--force`).

| Code | Name | When |
| --- | --- | --- |
| `0` | success | command completed |
| `1` | general | uncategorised failure / network error |
| `2` | not signed in | no profile or no usable token — run `crowi login` |
| `3` | forbidden | token lacks the required scope (`403 INSUFFICIENT_SCOPE`) — re-login with `--scope` |
| `4` | not found | page / resource does not exist (`404`) |
| `5` | conflict | optimistic-lock edit conflict (`409`) — re-run `edit`/`update` with `--force` to overwrite |
| `6` | invalid | bad arguments / client-side validation (`400` / `413` / `422`) |
| `7` | unavailable | server unavailable, or the feature is not enabled on this instance (`503`) |

`edit` and `update` send the page's `revision_id` for optimistic locking; if the
page changed while you were editing, the write returns `5` (conflict) and aborts
rather than clobbering — re-run with `--force` to overwrite the newer revision.

`mv` and `rm` each generate a fresh key (an Idempotency-Key), attach it to the request and print it to stderr as `Idempotency-Key: <key>` before sending. It protects a single invocation from being applied twice when the network is unreliable: if the same request reaches the server more than once, only the first copy takes effect. Running the command again without the key is a separate operation, so it is not deduplicated — `rm /some/page` twice attempts two deletes. Pass `--idempotency-key <key>` with the same arguments to continue an operation instead.

### `mv` and `rm` under page-level permissions

On a server where page-level permissions are in effect, review a move or a move to the trash first:

```bash
crowi mv /team/a /team/b --preview            # changes nothing; prints the token and confirmations
crowi mv /team/a /team/b --preview-token <token> --confirm-scope-change <digest>
crowi rm /team/a --preview
crowi rm /team/a --preview-token <token> --confirm-scope-change <digest>
```

- A move into another permission scope needs `--strategy adopt-destination` or `--strategy keep-original`; preview again with the strategy, then execute. `keep-original` is not available for a folder with no page of its own.
- When the preview asks for a destructive confirmation, add the `--confirm-destructive <digest> --confirmation-reason <reason>` it printed.
- Send the preview and the execute the same `--no-redirect` and `--recursive`. Changing any value is a new request: preview again.
- `--force` only re-reads the latest revision after an edit conflict; it never replaces a confirmation. `rm --completely` has no preview, and its key is optional.
- An operation that was accepted but did not finish is not reported as done: the command prints the operation id and the key and exits `1`. Run the same command with the same arguments and `--idempotency-key <key>` to continue it, or ask an administrator to run the repair.

On a server without page-level permissions the commands work as before, with no preview or confirmation.

## Single-file binary

`pnpm --filter @crowi/cli build:binary` produces a standalone `crowi`
executable under `packages/cli/dist/` using Node's native Single Executable
Application (SEA) support. The step bundles everything (commander +
`@crowi/api-contract`) into `dist/bin.sea.js`, generates the SEA blob, copies
the `node` binary, and injects the blob with `postject` (fetched via `npx`).

Notes:
- Requires `postject` (pulled on demand) and, on macOS, `codesign` to re-sign
  the patched binary.
- The browser-based `login` flow (`open`) is unavailable inside the SEA binary;
  use `crowi login --device` from the single-file build.

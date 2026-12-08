# @crowi/plugin-search-elasticsearch

Elasticsearch 9 search driver for Crowi 2.0. Indexes pages on create /
update / delete, serves the wiki search box, and rebuilds the whole
index from scratch on demand. Targets a `<indexName>-current` alias so
a rebuild can swap the underlying index atomically.

## Install

```bash
crowi-admin plugin add @crowi/plugin-search-elasticsearch
```

(or, in dev: `pnpm --filter @crowi/api add -D @crowi/plugin-search-elasticsearch`)

## Configure

### 1. Activate the driver in `crowi.config.json`

```jsonc
{
  "plugins": ["@crowi/plugin-search-elasticsearch"],
  "search": { "driver": "elasticsearch" }
}
```

A server restart is required when `search.driver` changes — Crowi
reads this file once at boot.

### 2. Fill in connection settings in the admin UI

Open `/admin/plugins` and edit `@crowi/plugin-search-elasticsearch`:

- **`url`** — `https://[user:pass@]host[:port][/indexName]`. The URL
  embeds the cluster password (Bonsai-style), so it is encrypted at
  rest with `CROWI_ENCRYPTION_KEY`.
- **`indexName`** — base index name (default `crowi`). The driver
  reads / writes the `<indexName>-current` alias.
- **`requestTimeout`** — per-request timeout in ms (default `5000`).
- **`analyzer`** — `default` / `kuromoji` / `sudachi` (see below).

## Post-save connectivity verification

Saving `url` / `requestTimeout` / the other connection settings from `/admin/plugins` triggers a non-blocking check after the save already succeeded and hot-reload has already run: a throwaway client (built from exactly the values you just saved, capped at a 10-second request timeout and no retries) calls the cluster's `info` API once, then closes. The admin UI shows the outcome ("saved, but verification failed" plus a fixed reason — unreachable / authentication failed / not found / unknown) without undoing the save.

This is an **info-only** check: it never touches an index, a document, or the `<indexName>-current` alias, and it never reflects whether the selected `analyzer` is actually usable on the cluster — analyzer plugin availability only surfaces when you run a rebuild (see the Caveats section above). It confirms the cluster is reachable and the credentials in `url` are accepted, nothing more. The result reflects only the api instance that handled your save request — it is not aggregated across replicas.

## Authorization and index freshness

Search applies the same authorization to every user, administrators included. Each indexed page carries its effective access policy (`effective_policy_id`), access generation (`access_generation`) and claim key (`access_claim_key`, `<pageId>:<policyId>`), and every query keeps only the pages the viewer may read. The reported total is the exact number of documents matching that filter (`track_total_hits`); a search that times out, fails on a shard or only returns a lower bound fails instead of reporting a partial count.

### When totals can be off

- Totals may overcount or undercount when the index is stale. A page whose reindex failed or lagged keeps its old document until it is reindexed. The API drops hits it cannot show from the returned page and subtracts them from the total, but it never sees documents outside that page.
- Bulk errors are logged and rebuilding continues; completion does not guarantee repair. If the rebuild log reports bulk errors, fix the cause and run the rebuild again.
- Concurrent writes can publish older documents even after strict reindex returns ok: true; rerun the rebuild after writes settle.
- Missing read evidence can overcount totals; repair the Page or authorization data, not just the index. A page whose stored access fields were broken by a direct database edit or an import still matches the filter; the API hides it from results, but rebuilding the index does not fix it.

### Single-document indexing

- An unset client or a free alias name makes single-document indexing a successful no-op; run the initial rebuild. Page edits made before the first rebuild are not replayed; the rebuild indexes every page as it is at that time.
- Authorization mappings are applied before writes to an existing alias. An index built before these fields existed gets them added on the first write; a failed mapping update fails that write and is retried on the next one.
- Pointer operations wait for strict reindex before removing markers. An operation that changes which access policy a page follows reindexes every affected page, and the page stays hidden from search results until that reindex succeeds.

### Repairing an alias conflict

Writes only ever go to the `<indexName>-current` alias (`require_alias`), so a write never creates an index under that name. If a concrete index named `<indexName>-current` exists where the alias should be (for example one auto-created by an older version), single-document writes fail and the log shows the warning code `SEARCH_INDEX_ALIAS_CONFLICT`. A concrete index occupying the alias name is not ready; delete that concrete index, then rebuild.

```text
# 1. Delete the concrete index (Kibana Dev Tools, or curl -X DELETE)
DELETE /<indexName>-current

# 2. Rebuild: creates a new index and points the alias at it
crowi-admin rebuild search
```

## Hot-reload (no restart needed)

This plugin implements `reconfigure`, so **saving connection settings
in the admin UI applies without a server restart**. When you save:

- the `url` / `indexName` / `requestTimeout` / `analyzer` changes are
  picked up by the live driver,
- a fresh Elasticsearch client is built and the previous one is closed
  in the background (its HTTP keep-alive pool drains),
- the admin UI shows a "saved — applied immediately" toast.

Mechanics: the driver holds its state in a `StateCell` (from the plugin
SDK's `ctx.state()`, not a hand-rolled module-scope variable). Each
operation (`query` / `index` / `remove` / `rebuild`) reads the cell
through `withValue()`, which snapshots the state for the call's whole
duration, so a save that lands mid-request cannot retarget an inflight
operation onto a different cluster — the next request sees the new
settings. The previous Elasticsearch client is closed once every
inflight operation that was still using it has settled (not the
instant `reconfigure` returns), so a save can never cut off a
request that's already in progress.

### Caveats

- **Analyzer changes need a manual rebuild.** Switching `analyzer`
  (`default` ↔ `kuromoji` ↔ `sudachi`) updates the setting immediately,
  but the **existing index keeps its old analyzer** — Elasticsearch
  analyzers are fixed at index-creation time. Run a full rebuild from
  `/admin/search` (or the rebuild action) to create a new index with
  the new analyzer and swap the alias to it.
- **Empty `url` → configured `url` is restart-only.** If `url` was
  empty at boot, the driver is not registered and there is nothing for
  `reconfigure` to mutate; configure a `url` and restart once. After
  that, all further changes hot-reload. Clearing a configured `url`
  (configured → empty) *is* handled live — search requests then fail
  with a clear `Search not configured` error until a `url` is set again.
- A rebuild that is already running when you reconfigure runs to
  completion against the cluster / index name it started with.

## Analyzer flavours

| Analyzer | Cluster requirement |
|---|---|
| `default` | No extra Elasticsearch plugin. |
| `kuromoji` | `analysis-kuromoji` plugin (Elastic-distributed). The dev image (`elasticsearch.Dockerfile`) preinstalls it. |
| `sudachi` | Third-party `analysis-sudachi` plugin + dictionary. **Not** bundled in the dev image — operators must build a derived image. Picking this without the plugin makes `rebuild()` fail. |

## Verifying hot-reload in dev

The dev `docker compose` stack includes an Elasticsearch service, so
you can exercise the hot-reload path end to end:

1. `docker compose up -d` — brings up mongo / redis / elasticsearch.
2. `pnpm dev` — starts api + web.
3. In `/admin/plugins`, set `@crowi/plugin-search-elasticsearch`'s
   `url` to `http://elasticsearch:9200/crowi` and save; restart once if
   the driver was previously unconfigured.
4. From `/admin/search`, run a rebuild to populate the index.
5. Change `requestTimeout` (or point `indexName` at a freshly rebuilt
   index) and save **without restarting**. The next search query uses
   the new settings — confirmed by the api log line
   `reconfigured elasticsearch search driver (...)`.

## See also

- RFC-0001 §"Search" for the migration story from the legacy ES7 indexer.
- [`@crowi/plugin-storage-aws-s3`](../plugin-storage-aws-s3) — another
  driver built on the same `ctx.state()` / `StateCell` hot-reload
  pattern.

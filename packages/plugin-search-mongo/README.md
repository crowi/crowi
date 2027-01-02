# @crowi/plugin-search-mongo

The default, **infra-free** search driver for Crowi 2.0. It searches live
data — the `Page` collection and each page's current `Revision` — with a
case-insensitive MongoDB `$regex` over **path / title / body**. No external
service, no separate search index: MongoDB alone powers search.

This is what makes the slim deployment (local file storage + mongo search)
searchable out of the box, with MongoDB as the only required infrastructure.

## When to use

- ✅ Small / mid-size wikis that don't want to run Elasticsearch / OpenSearch.
- ✅ Japanese (and other CJK) content: a `$regex` substring match is more
  practical than MongoDB `$text`, whose CJK tokenisation is weak.
- ❌ Large installs. A non-anchored `$regex` cannot use an index, so search
  scans the collection. Run
  [`@crowi/plugin-search-elasticsearch`](../plugin-search-elasticsearch)
  instead at scale.

## How it works

- **No index maintenance.** `index()` and `remove()` (called from the
  page-saved hook) are no-ops; there is nothing to keep in sync because the
  page body already lives in `Page` / `Revision`. `rebuild()` is omitted.
- **Two-pass query.** Path/title hits (the page title is its path) come first, then body hits: the remaining pages' current revisions are matched with one bulk `Revision.find` per batch. Both passes read every matching page in `_id`-ordered batches of `SEARCH_BATCH_SIZE = 5000`, so the total is the exact number of matches rather than a capped count, while only one batch plus the requested page of hits is held in memory. A large wiki pays for that with a scan proportional to its size on every search.
- **Newest-first mode.** `sort: 'updatedAtDesc'` is a separate walk that returns matches in `(updatedAt, id)` order with a continuation position instead of a total. One query examines at most `TIME_SORT_CANDIDATE_CAP = 5000` pages in batches of `TIME_SORT_BATCH_SIZE = 200`, and its database reads share `TIME_SORT_MAX_TIME_MS = 2000`; when either limit is reached it returns what it has found so far and the position to continue from. All its reads go to the primary.
- **Authorization.** Results follow the same rules for every user, administrators included: anonymous viewers see public pages only; other viewers see public pages plus pages they created or that are shared with them, or — once the page permission model decides access — pages whose effective access policy they may read. Drafts, deleted, wip / deprecated pages, redirects and pages in the middle of an access change are always excluded. The total counts exactly the pages that pass this filter.
- **Totals and broken data.** Missing read evidence can overcount totals even with live queries; an administrator must repair the Page or authorization data. A page whose stored access fields were broken by a direct database edit or an import can still match the filter; the API hides it from the results and subtracts it on the page it appears on, but not elsewhere.
- **Snippets.** Best-effort substring around the first match, with the
  match wrapped in `<mark>`. Not HTML-escaped — the web client sanitises
  before render.

## Configuration

None. The driver uses the same MongoDB connection as the rest of the app,
so its `configSchema` is empty. Select it with `search.driver: 'mongo'` in
the runner's `crowi.config.json` (this is the schema default).

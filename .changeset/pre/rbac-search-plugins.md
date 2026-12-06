---
"@crowi/plugin-api": major
"@crowi/plugin-search-mongo": minor
"@crowi/plugin-search-elasticsearch": minor
"@crowi/plugin-search-opensearch": minor
"@crowi/plugin-slack": patch
---

Search follows the new page permissions, and administrators use the same search authorization as everyone else. Breaking SDK change: `SearchQueryViewer.isAdmin` is removed, the API passes the resolved authorization as `SearchQuery.authorization` (`SearchAuthorizationFilter` is exported), and a driver must declare `supportsAuthorizationFilter: true` or `GET /search` answers 503 and `/app/info` drops `search`. The Mongo, Elasticsearch and OpenSearch drivers drop their administrator bypass, filter by each page's effective policy and link claims, and report exact totals. The Elasticsearch and OpenSearch drivers index each page's effective policy, treat indexing as a no-op until the first rebuild creates the alias, refuse to write when a concrete index holds the alias name, and refuse to switch the alias after a rebuild unless every document was acknowledged.

Plugins see `ctx.model('Page')` as a view that refuses generic writes, and `ctx.pageAccess.isReadableByEveryone` tells whether every signed-in user may read a page. Slack unfurls show a page's excerpt only when everyone may read it.

---
"@crowi/api": minor
"@crowi/plugin-api": major
"@crowi/plugin-search-mongo": minor
"@crowi/plugin-search-elasticsearch": minor
"@crowi/plugin-search-opensearch": minor
---

Administrators use the same search authorization as other users. Search no longer shows an administrator pages they are not allowed to read, and the three search plugins no longer skip the permission filter for administrators. Search totals count documents matching the authorization filter. The MongoDB driver counts every match instead of stopping at 5000 candidates, and the Elasticsearch and OpenSearch drivers request an exact count and fail the search instead of reporting a lower bound. A stale search index can still make the total over- or under-count until it is rebuilt.

Breaking SDK change: SearchQueryViewer.isAdmin is removed, SearchAuthorizationFilter is exported, and search drivers must declare supportsAuthorizationFilter. The API passes the resolved authorization as `SearchQuery.authorization`, and a registered driver that does not declare `supportsAuthorizationFilter: true` makes `GET /search` answer 503 and drops `search` from the `/app/info` capabilities. Drivers may also implement `isIndexingAvailable()`; the Elasticsearch and OpenSearch drivers now treat single-document indexing as a successful no-op until the first rebuild creates the index alias, refuse to write when a concrete index occupies the alias name (`SEARCH_INDEX_ALIAS_CONFLICT`), and index each page's effective access policy, access generation and claim key with their mapping applied before the first write.

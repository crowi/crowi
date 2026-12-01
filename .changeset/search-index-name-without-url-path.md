---
"@crowi/plugin-search-elasticsearch": patch
"@crowi/plugin-search-opensearch": patch
---

The search plugins now use the configured index name when the connection URL does not name an index. Before, a URL without a path always used the index `crowi`, so two wikis sharing one cluster with different index names wrote into the same index. A deployment whose URL has no path and whose index name is set to something other than `crowi` was in fact using `crowi`: after upgrading, stop the api and run `crowi-admin rebuild search` to build the index under the configured name (the old `crowi-*` indices are left in place for you to remove), or add `/crowi` to the URL to keep using the old index.

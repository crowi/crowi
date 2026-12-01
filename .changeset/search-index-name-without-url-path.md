---
"@crowi/plugin-search-elasticsearch": patch
"@crowi/plugin-search-opensearch": patch
---

The search plugins now use the configured index name when the connection URL does not name an index. Before, a URL without a path always used the index `crowi`, so two wikis sharing one cluster with different index names wrote into the same index.

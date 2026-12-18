---
'@crowi/plugin-search-elasticsearch': patch
'@crowi/plugin-search-opensearch': patch
---

Searching within a page tree on Elasticsearch or OpenSearch now matches the tree path literally. A tree path containing `*`, `?` or a backslash no longer returns pages from a different tree.

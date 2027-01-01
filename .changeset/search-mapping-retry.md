---
'@crowi/plugin-search-elasticsearch': patch
'@crowi/plugin-search-opensearch': patch
'@crowi/plugin-api': patch
'@crowi/api': patch
---

Fixed pages staying hidden after an upgrade when Elasticsearch or OpenSearch briefly refused to update the index mapping. The server now tries again by itself, sends the mapping once instead of once per page, and logs the kind of failure.

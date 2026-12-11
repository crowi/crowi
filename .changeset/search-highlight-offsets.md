---
'@crowi/plugin-search-elasticsearch': patch
'@crowi/plugin-search-opensearch': patch
---

Speed up searches on wikis with long pages: building the result excerpts no longer needs to re-analyze each matching page body, because the index now stores text offsets for bodies.

To get the speed-up, rebuild the search index once after upgrading with `crowi-admin rebuild search`. Until then search keeps working as before, at the previous speed. The rebuilt index is larger than the old one, and both exist side by side while the rebuild runs.

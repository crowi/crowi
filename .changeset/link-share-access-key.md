---
"@crowi/api": patch
"@crowi/web": patch
"@crowi/api-contract": patch
"@crowi/plugin-api": patch
"@crowi/plugin-search-elasticsearch": patch
"@crowi/plugin-search-opensearch": patch
---

Link-share URLs now carry an unguessable key, and only the people who manage the share can see it, replace it, and remove participants. URLs handed out before this release no longer admit new people, and turning link sharing off removes those who joined. On wikis using the new page permissions, rebuilding the search index is recommended.

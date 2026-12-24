---
'@crowi/api': minor
'@crowi/web': patch
'@crowi/api-contract': patch
'@crowi/plugin-api': patch
'@crowi/cli': patch
'@crowi/plugin-search-mongo': minor
'@crowi/plugin-search-elasticsearch': minor
'@crowi/plugin-search-opensearch': minor
---

Customized feeds: save a list of pages narrowed by conditions on paths, authors, times, page types and now a keyword, then read it on the web, from the command line (`crowi feed`, including `--text`) or from AI clients over MCP, and share it with the workspace. Every reader sees only the pages they can read, newest update first. With Elasticsearch or OpenSearch, stop all api replicas, update them to the same version and run `crowi-admin rebuild search` once to enable keyword feeds (until then, search and feeds without a keyword keep working). The default MongoDB search needs no extra step.

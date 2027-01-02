---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/web": patch
"@crowi/cli": patch
---

Customized feeds can now be used from AI clients and the command line: eight `crowi_*_feed` MCP tools and a `crowi feed` command group (list, show, read, preview, create, edit, delete, schema). External MCP connectors can be granted `feeds:read` / `feeds:write` together with the page scopes; a connection made before this release has to be connected again to use the feed tools.

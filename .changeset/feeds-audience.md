---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
'@crowi/cli': patch
---

A customized feed can now be shared with specific people and roles, not only with everyone or nobody: choose "Specific people" on the web, pass `--visibility restricted` with `--share-with-user` or `--share-with-role` to `crowi feed create` or `edit`, or pass `audience` to the MCP feed tools. Only those people and the creator can open the feed and get its Crowi notification, removing someone from a role takes effect on their next request, and only the creator sees who it is shared with.

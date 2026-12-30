---
'@crowi/api': patch
---

MCP tool results now describe the people attached to a page (its creator, last editor, revision authors) by id, username and name only. Listings, page history, search results and backlinks also carried the whole profile, including the email address. `crowi_whoami` still returns your own address to a token with `profile:read`.

---
"@crowi/api-contract": major
"@crowi/api": major
"@crowi/web": major
"@crowi/cli": major
---

`PUT /api/pages` no longer accepts `grant`: an existing page's visibility changes only through `PUT /api/pages/grant`, and a body update that sends `grant` (or any other unknown field) is now rejected with 400 instead of being applied or ignored. `POST /api/pages` keeps `grant` as the new page's initial visibility, written with the first insert, and the create and update request bodies now refuse unknown fields. The web editor, `crowi create --grant` and the MCP `crowi_create_page` tool keep setting the initial visibility; `crowi update` / `crowi edit` and the MCP `crowi_update_page` tool send the body only, and the MCP tools reject unknown arguments. Content saves are now pinned to the revision they were edited from, so a save that lost to a concurrent change is reported as a retryable failure rather than silently overwriting it.

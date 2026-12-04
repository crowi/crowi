---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/cli": minor
"@crowi/web": minor
---

A page update or a revision restore refused to someone who can read the page but lacks edit permission now answers `403 PAGE_NOT_GRANTED` with `details.requiredLevel: edit` instead of a 404, and a missing `pages:write` scope stays a separate `INSUFFICIENT_SCOPE` 403 naming the scope. The CLI and the MCP tools show the required level, and the Web restore button explains the refusal in Japanese and English; pages the caller cannot read, missing pages, and page or draft creation keep their previous answers. Stop every api replica and start them on the same build before resuming; until then the old and new builds explain a refusal differently.

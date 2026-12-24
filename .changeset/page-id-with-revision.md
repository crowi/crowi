---
'@crowi/api': patch
---

`GET /pages` with both `page_id` and `revision_id` now returns the requested revision instead of silently returning the latest one, so `crowi get <page id> --revision <id>` and the MCP `crowi_get_page` tool show the past version. A `revision_id` that is not a valid id is now answered with 404, by id and by path.

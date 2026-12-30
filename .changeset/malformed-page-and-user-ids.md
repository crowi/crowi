---
'@crowi/api': patch
---

`GET /api/pages` with a malformed `page_id` now answers 404, and `GET /api/pages/list` with a malformed `user` answers an empty list. Both used to fail with a 500.

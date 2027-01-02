---
"@crowi/api": patch
"@crowi/api-contract": patch
---

Keep a per-user read state for customized feeds: `POST /api/pages/read` and `/api/pages/unread`, `?unread=true` and a `read` field on feed items, `GET /api/feeds/unread-counts`, and marking a whole feed read with undo. A page saved on the web counts as read for its author, pages updated more than seven days before the first use count as read, and the public list of users who viewed a page is unchanged.

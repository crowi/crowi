---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
---

Token scopes now also apply to attachment delivery, bookmarks, user pages, recently viewed pages and your own Role list (which now requires `pages:read`), so a token limited to other scopes can receive `403 INSUFFICIENT_SCOPE` there; adding a bookmark returns the page as a list row. A token without `profile:read` no longer receives your email address from the signed-in user endpoint.

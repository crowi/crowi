---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
---

Token scopes now also apply to attachment delivery, bookmarks, user pages and recently viewed pages, so a token limited to other scopes can receive `403 INSUFFICIENT_SCOPE` there; adding a bookmark returns the page as a list row. A token without `profile:read` no longer receives your email address from the signed-in user endpoint.

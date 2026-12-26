---
"@crowi/api": patch
"@crowi/api-contract": patch
---

Add the customized feeds HTTP API under `/api/feeds` (list, create, read, update, delete, `schema`, rate-limited `preview` and `items`, behind the `feeds:read` / `feeds:write` scopes, with `pages:read` also required to evaluate a feed) plus `DELETE /api/admin/feeds/{id}` for an administrator's web session to remove a workspace feed, and publish the routes in the typed client and OpenAPI document.

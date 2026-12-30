---
'@crowi/api': patch
'@crowi/cli': patch
---

Listing your bookmarks (`GET /api/bookmarks/me`), adding one (`POST /api/bookmarks`) and rendering a preview (`POST /api/pages/preview`) now need the `pages:read` scope, the first two in addition to their bookmark scope. A token that holds only `bookmarks:read` or `bookmarks:write` is refused there with `INSUFFICIENT_SCOPE`. Browser sessions are unaffected, and the `crowi bookmark` commands now name both scopes when they ask you to log in again.

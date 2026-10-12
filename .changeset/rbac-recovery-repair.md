---
"@crowi/api": minor
"@crowi/admin-cli": minor
"@crowi/web": minor
"@crowi/api-contract": minor
---

Administrators can now repair the page permission state the recovery listing reports: `crowi-admin access-repair` previews and applies seven repairs (add a manager to a policy, re-point a page whose permission pointer is broken, resume or close an operation whose outcome cannot be judged, release or take over a stale transition marker, and rebuild a user's relation rows) while every API server is stopped, each listing row says which repair applies to it, and the admin access screen shows a repair's result by id and retries the notifications it still owes after the restart. Re-pointing a page that has no permission pointer at all is refused when its legacy visibility is not public, so a restored private page is never published under the root.

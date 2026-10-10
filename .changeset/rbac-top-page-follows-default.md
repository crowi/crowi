---
"@crowi/api": patch
"@crowi/api-contract": minor
---

The top page `/` can no longer hold page permissions of its own: its permissions are always the wiki-wide default edited on the admin Access page. Setting or replacing a policy on `/` is refused with `409 ROOT_PAGE_FOLLOWS_DEFAULT` before anything is written, so a manager of the top page can no longer re-point every page in the wiki to it. Moving or restoring a page with its own permissions to `/` is refused too, while a move that adopts the default stays allowed. A policy `/` already holds can still be removed, which puts the top page back on the wiki-wide default.

The page access summary and policy read now return `ownPolicyAllowed`, which is `false` only for `/`, so a client can show that the top page follows the wiki-wide default instead of offering its own policy.

---
"@crowi/api": patch
"@crowi/api-contract": minor
---

The top page `/` never holds page permissions of its own: its permissions are always the wiki-wide default edited on the admin Access page. Setting, replacing or removing a policy on `/` is refused with `409 ROOT_PAGE_FOLLOWS_DEFAULT` before anything is written, so a manager of the top page cannot re-point every page in the wiki to it. Moving or restoring a page that would keep its own permissions onto `/` is refused with the same `409 ROOT_PAGE_FOLLOWS_DEFAULT`, in its preview and its execute, while a move that adopts the default stays allowed.

Only the page access summary returns `ownPolicyAllowed`, which is `false` only for `/`, so a client can show that the top page follows the wiki-wide default instead of offering its own policy.

The top page is also always public under the legacy visibility: `PUT /pages/grant` refuses any grant but public on `/` with `400 TOP_PAGE_GRANT_PUBLIC_ONLY`. A rename, a subtree rename or a restore that would land a page that is not public at `/` (when `/` does not exist) is refused with the same `400 TOP_PAGE_GRANT_PUBLIC_ONLY`, in its preview and its execute, before anything is written; a public page may still be moved or restored to `/`. This legacy grant check applies only under the legacy authority: under the new page permissions the legacy grant is inert, so a page of any legacy visibility may be moved or restored onto `/` by a move that adopts the default. The `authorization-backfill` and `authorization-freeze` migrations stop on a `/` that is not public with `top-page-not-public:<page id>`; make `/` public before the cutover.

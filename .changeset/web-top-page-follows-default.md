---
"@crowi/web": patch
---

The page access panel on the top page `/` now says the page follows the wiki-wide default permissions and lists them read-only, with no action to set permissions of its own; administrators get a link to the admin Access page to edit the default. If `/` still holds permissions of its own from earlier data, the panel explains that the top page cannot keep them and offers only the return to the default. A `409 ROOT_PAGE_FOLLOWS_DEFAULT` refusal is shown as a clear message instead of a bare error code.

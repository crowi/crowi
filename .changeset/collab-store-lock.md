---
'@crowi/api': patch
---

Fixed unsaved collaborative edits that could disappear an hour later on deployments that use Redis. When one server was storing a page, another server skipped its own store of that page and never retried it, so an edit made just before closing the tab could be missing from the stored draft.

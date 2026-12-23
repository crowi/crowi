---
'@crowi/api': patch
---

Fix pages that could stay out of search after catching up the search index. `crowi-admin rebuild search-work --retry` and the permission recovery sweep in the admin screen skipped one page each time a batch reached its 5 second limit, and still reported success. If search is missing recently edited pages, run `crowi-admin rebuild search-work --retry` once after upgrading.

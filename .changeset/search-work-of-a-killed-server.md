---
'@crowi/api': patch
---

Fixed: when the server was killed while a page move or a permission change was updating the search index, some pages could stay unreadable, and neither the recovery listing nor `crowi-admin rebuild search-work --repair` found them. Both now do, so the change can be finished.

---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.13. A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds. When the server was killed while a page move or a permission change was updating the search index, the recovery listing and `crowi-admin rebuild search-work --repair` now find the pages left unreadable, so the change can be finished. On narrow screens, a folder's header shows its name in a smaller size without overlapping the buttons.

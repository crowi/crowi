---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed unsaved edits that could be lost although everyone saw them. An edit that reached a second server was not stored by it when the server it was typed on went down first. An edit typed within a second and a half after the page was updated from outside the editor could be missing from the stored draft as well, with a single server too.

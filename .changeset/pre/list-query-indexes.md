---
'@crowi/api': patch
---

Bookmarks now record the time they were made, so "My bookmarks" lists them newest first instead of in the order of the server's last restart. The notification list, the unread notification count, the bookmark list and the newest-first page list are now served from database indexes instead of sorting every row in memory.

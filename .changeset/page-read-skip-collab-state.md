---
'@crowi/api': patch
---

Opening a page and serving its attachments no longer load the page's stored realtime-editing state, which can reach several megabytes; only the realtime editor reads it.

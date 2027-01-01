---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed edits that could be missing from the stored draft after a restart. The server now waits a few seconds for open pages to be stored before it stops.

---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed the server stopping when the database failed to record an edit while someone was typing. Editing now continues, and the edit is stored with the next automatic save.

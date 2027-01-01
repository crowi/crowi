---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed the server querying the database once a minute, until it was restarted, for every page whose text someone had deleted without saving.

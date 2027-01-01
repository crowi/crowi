---
'@crowi/api': patch
---

Fixed the server stopping when someone edited a page while Redis was unreachable for more than about ten seconds. Editing now continues, edits are kept right away, and servers exchange what they missed once Redis is back.

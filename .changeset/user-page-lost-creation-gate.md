---
'@crowi/api': patch
---

Fixed a user page creation staying in the recovery listing when two servers created the same missing user page at the same time and the second one was still waiting for the first. Creations already left behind this way are cleared after the server starts.

---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed a page staying in the server's memory after everyone had closed it, when its text was replaced from outside the editor within a second of a close. This affected servers that use Redis.

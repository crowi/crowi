---
'@crowi/api': patch
---

Removed the `UpdatePost` and `Tracking` models left over from Crowi v1, which nothing in Crowi uses. Their data stays in the database. A plugin of your own that lists either of them in `modelAccess` has to drop it, or it is not activated.

---
'@crowi/api': patch
'@crowi/plugin-search-mongo': patch
---

Read less from MongoDB when saving a page, listing notifications, permanently deleting a page, searching with the MongoDB driver and showing attachment usage. Responses and notifications are unchanged. Two indexes (on `watchers` and `notifications`) are created automatically at startup.

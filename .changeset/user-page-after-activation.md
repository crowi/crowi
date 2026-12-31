---
'@crowi/api': patch
---

Fixed: when someone's account was activated while the permissions of many pages were being changed, their user page could stay missing until an administrator retried it. The server now finishes it by itself shortly afterwards, and also finishes the ones left over when it starts.

---
"@crowi/api": patch
---

Page lists, the sidebar page tree, backlinks and search are fast again on wikis that use the page access model with many access policies: checking what a reader may see no longer reads each access policy one at a time, and a page list or a search checks the reader's access once per request instead of twice.

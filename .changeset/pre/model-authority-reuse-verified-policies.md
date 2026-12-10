---
"@crowi/api": patch
---

Page lists, the sidebar page tree, backlinks and search respond faster on wikis that use the page access model with many access policies: an access setting that has already been read and verified is reused instead of being read from the database on every request. Changes to a page's access still take effect on the next request.

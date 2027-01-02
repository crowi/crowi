---
'@crowi/api': patch
---

Add the storage and evaluator for customized feeds: saved feed definitions, private and workspace visibility, a 50-feed cap per owner, newest-first evaluation with cursor paging and `since`, and a `{ updatedAt: -1, _id: -1 }` Page index. No HTTP route exposes them yet.

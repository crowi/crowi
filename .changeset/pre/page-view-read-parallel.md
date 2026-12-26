---
"@crowi/api": patch
---

Reduce database round trips when opening a page by parallelizing independent reads and reusing its authorization snapshot.

---
'@crowi/web': patch
---

Fix the rename dialog so a new path pasted over the whole field right after opening it replaces the old path. On a slow machine the new path could land after the parent path, giving an invalid path with a double slash.

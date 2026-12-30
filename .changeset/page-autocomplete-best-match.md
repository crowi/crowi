---
'@crowi/api': patch
---

Page path completion now always offers the best matches first. When more than 200 pages matched what was typed, the page with exactly that path or name could be missing from the suggestions. A path typed without its leading slash (`docs/api`) is matched as the path itself as well.

---
'@crowi/api': patch
---

Page listings and moving a page together with its descendants now match the page path literally. A path containing `.`, `(`, `|` or other regular-expression characters no longer takes in pages outside that path, and a malformed path no longer fails the request with a server error.

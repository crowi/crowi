---
'@crowi/api': patch
---

Saving an HTML artifact whose CSS has a very large number of rules no longer keeps the server busy. The check now takes time in proportion to the size of the CSS, and empty rules and comments are now limited to 100,000 per document.

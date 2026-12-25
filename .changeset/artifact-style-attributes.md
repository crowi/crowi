---
'@crowi/api': patch
---

Style attributes now work in HTML artifact pages. A chart or table whose script writes `style="height: 40px"` into the page was saved without an error but shown without that style; writing the attribute directly in the HTML was refused. A style attribute is checked for external references when the page is saved, like the rest of the CSS. Existing pages need no change.

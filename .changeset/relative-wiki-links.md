---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/api-contract': patch
---

Relative links now work: Markdown links such as `](sibling)` or `](..)` and explicit relative wikilinks (`[[./x]]`, `[[../x]]`) open the page they name from the current page's directory without a full reload, and appear in that page's backlinks. Pages written earlier get their backlinks the next time they are saved.

---
'@crowi/web': patch
---

Pages load less up front: the stylesheet every screen blocks on is about 280KB smaller because the Japanese font is declared once instead of once per weight, the page view, user page, trash and editor load about 115KB less JavaScript, and viewing a page fetches its backlinks once instead of twice, so "Read More" opens the next backlinks without waiting.

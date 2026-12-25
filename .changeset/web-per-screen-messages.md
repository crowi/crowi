---
'@crowi/web': patch
---

Screens load less because they no longer download the texts of other screens: the first load of the sign-in screen goes from 323 KB to 220 KB of compressed JavaScript, and of a page view from 622 KB to 536 KB.

---
'@crowi/web': patch
'@crowi/api': patch
---

An open HTML artifact no longer starts over when its page is updated: the new content swaps in once it has loaded, a maximized or full-screen view stays as it is and shows who updated the page, and the scroll position and `location.hash` carry over.

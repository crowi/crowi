---
'@crowi/api': patch
---

The maintenance recovery repair now always retires a Page's link share and link claims when it leaves the Page following a different access policy. Before, adopting an abandoned marker never retired them, and a re-point that stopped after re-pointing the Page skipped them when it was resumed, so a link key or claim taken under the old policy kept granting access under the new one. A retirement that cannot finish now keeps the repair pending until a resume completes it.

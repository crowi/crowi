---
'@crowi/api': patch
---

A Page that starts following a different access policy now loses its link share and link claims before it becomes readable under the new policy, whether a move, rename, trash, restore or maintenance recovery repair caused it. Before, a move retired them only after the Page was released and ignored a retirement that could not finish (a Page with more than 200 claimants, or a stop in between), and two recovery repair paths never retired them, so a link key or claim taken under the old policy could keep granting access under the new one when it also shared by link. A retirement that cannot finish now keeps the Page in transition until a resume completes it. A link claim whose key was checked just before the Page moved on is also no longer granted at the Page's new state.

---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed a page's old text mixing into its new text on deployments with several servers. When a page was updated through the API or reverted while people had it open on different servers, the editor could show the old and the new body joined together, and that text was stored in the draft.

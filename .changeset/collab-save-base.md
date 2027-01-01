---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed saving on deployments with several servers: once someone connected to another server had saved the page, your own save was refused as an external change, and reloading right away did not help. The save now goes through and keeps what the other person saved.

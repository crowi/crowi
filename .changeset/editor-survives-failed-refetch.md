---
'@crowi/web': patch
---

Keep the editor open when reloading the page data in the background fails, for example while the network comes back. The editor used to be replaced by an error screen, which could lose text that was not saved yet.

---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Fixed: a permission change that took longer than the browser waits showed as failed while it was still running. It now shows its progress (pages done out of all) on the permission panel and the change review screen, keeps going if you close the screen, and continues automatically after a server restart.

---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/admin-cli': patch
---

`crowi-admin access-repair` no longer quietly moves a page onto wider permissions. `repoint-page` and `adopt-marker` can now point a page at its own policy as well as the one above it, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. The preview lists the targets it compared and the evidence for choosing between them.

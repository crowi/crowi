---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/admin-cli': patch
---

`crowi-admin access-repair` no longer quietly moves a page onto wider permissions. `repoint-page` and `adopt-marker` can now point a page at its own policy as well as the one above it, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. The preview lists the targets it compared and the evidence for choosing between them.

Fix `adopt-marker` failing on ordinary pages while keeping the wiki-wide permission gate, which blocked page creation and permission changes until it was released. A repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.

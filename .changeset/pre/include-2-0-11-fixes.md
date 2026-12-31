---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.11. A permission change that took longer than the browser waits no longer shows as failed while it is still running: the permission panel and the change review screen show its progress (pages done out of all), it keeps going if you close the screen, and it continues automatically after a server restart. Saving, moving or deleting a page no longer reads every backlink in the wiki; the server adds the index it needs when it starts. `crowi-admin access-repair` no longer quietly moves a page onto wider permissions: `repoint-page` and `adopt-marker` can point a page at its own policy, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. `adopt-marker` no longer fails on ordinary pages while blocking page creation and permission changes across the wiki; a repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.

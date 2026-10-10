---
"@crowi/api-contract": patch
"@crowi/api": patch
"@crowi/web": patch
---

The wiki-wide default permissions always include everyone. A replacement of the default that leaves everyone out is refused with `400 VALIDATION_ERROR` and the binding error `everyone-required`, and the root policy read now carries `everyoneRoleId`. On `/admin/access` the everyone entry is shown first as a fixed row (Role / everyone) with no delete button, and only its level (read, comment, edit, manage) can change. In the page permission panel, everyone is likewise shown first as a fixed row, and choosing "none" saves the page's policy without everyone; a policy with nothing left in it cannot be saved.

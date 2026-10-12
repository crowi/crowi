---
"@crowi/api-contract": minor
"@crowi/api": minor
"@crowi/web": minor
---

Administrators can now manage Roles for the upcoming page permission model from the admin area: create, rename, describe and deactivate Roles, add and remove members (including members whose user account has since been deleted), see which policies use a Role, and map external identity-provider groups to a Role. A new Access page shows the root access policy and lets an administrator replace it with an explicit confirmation when the change would lower everyone's access or leave nobody able to manage it, lists an administrators-only audit trail of these changes, and lists what is broken or stuck in the authorization state together with an explicit sweep that resumes interrupted changes. Every change is idempotent under its Idempotency-Key and reports whether it finished or is still waiting to take effect. Page access is not yet decided by Roles: attaching Roles to page permissions arrives in a later release. The audit trail names who made each change and the user it concerns by name and username (the id shows on hover), from a `userNames` map that `GET /admin/access/audit` now returns alongside its items (never an email).

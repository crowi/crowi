---
"@crowi/api": patch
"@crowi/web": patch
"@crowi/api-contract": patch
---

Saving the AI integrations policy no longer overwrites a change another administrator made in the meantime: the save is refused and the latest settings are shown. The client list and each user's authorized apps now say when the current policy stops a service. With the maximum access set to read only, approving a tool on your own computer also offers read only.

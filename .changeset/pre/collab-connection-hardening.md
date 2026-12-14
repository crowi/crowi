---
"@crowi/api": patch
"@crowi/collab": patch
"@crowi/web": patch
---

Hardened realtime collaboration connections: what a read-only connection can send to editors is now restricted, only people who actually edited are recorded as collaborators, and revoking a credential now closes the collaboration, presence and notification connections opened with it.

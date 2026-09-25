---
"@crowi/api": minor
---

Add the storage and evaluation foundation of the RFC-0026 page authorization model: Role, membership, policy, link-claim and per-actor authorization state collections, the `PageAuthorizationService` facade with its read adapters and model evaluator, and a fresh-install root policy that grants `everyone: manage`. Page visibility is still decided by the existing rules, so what users can see does not change, except that a draft with no recorded creator is now hidden (404) instead of failing with a server error.

Startup now builds and verifies the authorization collections and the `pages` indexes explicitly, and stops with a controlled error when an index that Crowi declares already exists with different options (MongoDB codes 85 and 86) instead of silently ignoring the conflict. Indexes Crowi does not declare are left untouched. See the operations guide "Repairing the authorization indexes" (`operations/authorization-indexes`) for how to read the startup log line and drop the conflicting index.

---
'@crowi/collab': patch
'@crowi/api': patch
---

Publish `@crowi/collab` to npm. `@crowi/api` depends on it, so installing `@crowi/api` from npm failed with `E404`. The official Docker images were not affected.

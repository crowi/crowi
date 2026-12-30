---
'@crowi/api': patch
'@crowi/admin-cli': patch
---

`crowi-admin rebuild backlink [--dry-run]` now runs: it recomputes backlinks page by page from each page's current revision, shows progress, and can be re-run after an interruption or a failure.

---
'@crowi/admin-cli': patch
'@crowi/api': patch
---

`crowi-admin import plan` plans the import of a bundle against the target wiki while it stays up, changing nothing. `--write-mapping` creates a mapping file whose every needed decision is `"?"` with its meaning and choices, and `--mapping ... --out ...` writes the plan and its SHA-256 once every field is filled. A missing decision exits with code `3`.

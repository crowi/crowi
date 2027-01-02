---
'@crowi/admin-cli': patch
'@crowi/api': patch
---

`crowi-admin import status` shows the recorded import runs while the wiki stays up. `crowi-admin import recover` releases the claim left by an import process that has ended, and `crowi-admin import discard` removes the record of an import that has not started writing. Both show the record and ask for confirmation, or take `--yes`.

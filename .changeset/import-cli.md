---
'@crowi/admin-cli': minor
'@crowi/api': minor
---

`crowi-admin import apply` applies an accepted plan and finishes the import while the wiki is stopped: it refuses a plan file whose SHA-256 differs from `--accept`, asks before it connects to the database, shows the finished write steps, and resumes an interrupted write or finishing with the same command. `crowi-admin import verify` checks a finished import again. The admin CLI reference now describes the whole import procedure and how to recover when it stops.

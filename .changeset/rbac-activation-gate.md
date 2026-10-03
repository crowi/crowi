---
"@crowi/api": minor
---

Page permission protection can now be switched on in three stages by operator-applied migrations (`authorization-enable-revision-staging`, `authorization-enable-page-marker-producers`, `authorization-enable-model-authority`), each run with `crowi-admin migrate apply --id <id>` while every API replica is stopped. A bare `migrate apply`, boot, and `migrate status` leave these migrations out, so routine upgrades never enable a stage, and `crowi-admin migrate plan` shows each stage's state with its prerequisite verdict in a separate maintenance-only section.

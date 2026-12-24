---
'@crowi/cli': patch
---

`crowi rm` and `crowi mv` now say to run the command with `--preview` first when the wiki requires a review and no `--preview-token` was given, instead of reporting that the preview is stale.

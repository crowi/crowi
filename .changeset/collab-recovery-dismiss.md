---
'@crowi/web': patch
---

Fix the realtime editor's browser backup of unsaved text. Dismissing the "restore unsaved changes?" prompt from an earlier visit no longer stops the backup of what you are typing now, so a crash or a closed tab after the dismissal no longer loses that text. A periodic backup older than 24 hours is no longer offered ahead of a kept copy that is still waiting to be resolved.

---
'@crowi/api': patch
---

Fix mention notifications being silently lost when one save mentions several users. An index on the activity log rejected entries created in the same millisecond; it is now removed automatically the next time the api starts, with no operator action.

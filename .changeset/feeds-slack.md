---
"@crowi/plugin-slack": minor
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/plugin-api": patch
"@crowi/web": patch
---

Feed notifications now reach Slack: the Slack plugin posts each feed digest to the chosen channel and lists public channels for the feed's settings. Administrators must add the `channels:read` scope to the Slack app (regenerate the manifest, then reinstall the app); link unfurling keeps working until they do.

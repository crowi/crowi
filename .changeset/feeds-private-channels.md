---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/plugin-api': patch
'@crowi/plugin-slack': patch
'@crowi/cli': patch
'@crowi/web': patch
---

Feed Slack notifications can be sent to private channels that the feed owner and the Crowi app are both in; the name of a private channel is shown to the owner only. To use private channels, update the Slack app with the new manifest (`groups:read`, `users:read`, `users:read.email`) and reinstall it; public channels keep working without it.

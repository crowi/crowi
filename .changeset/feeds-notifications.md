---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/plugin-api": patch
"@crowi/web": patch
---

Saved feeds can now notify: a feed's creator can store a Slack delivery schedule through the API (sending needs a plugin that posts to Slack), and anyone who can read a feed can turn on a bell notification that counts its new pages. The notification list and bell show these, and the creator is told in the bell when Slack delivery is paused.

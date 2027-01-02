---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Editing a feed no longer silently overwrites changes made elsewhere: a save that meets a newer version asks whether to keep editing, load it or overwrite it, and an open editor picks up changes made by another tab or an AI tool. The preview now shows how many more pages match. Stop every api replica and upgrade the api and web together.

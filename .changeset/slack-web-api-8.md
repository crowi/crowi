---
"@crowi/plugin-slack": patch
---

Update `@slack/web-api` to 8, which no longer depends on axios. Link previews work as before. A bot token with a line break inside it is refused before anything is sent.

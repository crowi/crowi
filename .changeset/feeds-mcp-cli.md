---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
---

Feeds can now be read from AI tools (MCP) and the CLI: only the unread pages, with their Markdown bodies or a short summary of what changed since you last read them, and marked as read afterwards. A page updated after you read it is not marked. Feed notifications (Slack and your own Crowi notification) can be set from `crowi_update_feed` and `crowi feed notify`.

---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/web": minor
---

Claude Code and the Codex CLI can now connect to a wiki's MCP server without an access token: the command shown in personal settings opens Crowi in the browser, where the user picks read only or read and write and approves. It works without any administrator setup, including on wikis where AI integrations are off, and the connection appears under Authorized apps as `MCP client (Claude Code, Codex, etc.)`. Its token only works for MCP and only for reading and writing pages and adding files. The wiki must be served over https (or opened on localhost); elsewhere personal settings explains why and shows the access token steps, which also remain available, folded, for CI and permission proposals. Personal settings also lists the AI services an administrator allowed, with how to add the MCP URL to each service's custom connector.

---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
---

Administrators can let external MCP clients such as ChatGPT and Claude.ai connect over OAuth from the new "AI integrations" admin screen: turn the feature on, list the allowed client metadata hosts (one click for ChatGPT, Claude and Muse), cap external access at read-only or read/write, and add, approve or revoke clients and see who is connected. External access stays off until an administrator turns it on. Users see each connection's host and MCP resource under their OAuth sessions and can revoke it there. External clients always show a consent screen naming the client, its host and the signed-in account, where the user chooses read-only or read/write access; Crowi now publishes Protected Resource Metadata for the MCP URL and adds `iss` to authorization responses, issues a refresh token only to clients whose metadata document allows it, and no longer serves the public `/oauth/client-info` endpoint.

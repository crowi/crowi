---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/web": patch
---

MCP clients can now attach files to a page: `crowi_begin_attachment_upload` issues a 10-minute upload URL, the client PUTs the raw bytes to it, and the response carries a Markdown snippet for `crowi_update_page`. Also raises the web proxy's request-body limit so large uploads through the Next rewrite are no longer truncated.

---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
'@crowi/cli': minor
---

HTML artifacts can now be embedded in the text of a Markdown page. Store the HTML with `crowi attach add --artifact` or the MCP tool `crowi_embed_html`, which takes the HTML directly so that AI services without other access to the wiki can use it, put the returned line in the body as its own paragraph, and it runs there in an isolated sandbox, with buttons to open it full screen and to reload it. The HTML is validated at upload by the artifact rules, is limited to 256 KiB, and needs artifact delivery to be configured on the server.

---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
'@crowi/cli': minor
---

HTML artifacts can now be embedded in the text of a Markdown page. Upload an HTML file as an embeddable attachment with `crowi attach add --artifact` or `artifact: true` on the MCP tool `crowi_begin_attachment_upload`, put the returned line in the body as its own paragraph, and it runs there in an isolated sandbox, with buttons to open it full screen and to reload it. The HTML is validated at upload by the artifact rules, is limited to 256 KiB, and needs artifact delivery to be configured on the server.

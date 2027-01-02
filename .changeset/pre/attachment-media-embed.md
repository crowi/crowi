---
'@crowi/api-contract': minor
'@crowi/api': minor
'@crowi/web': minor
---

Attached MP3 and WAV audio and MP4 and WebM video can now be played inside a page body, written as `@[audio](url)` or `@[video](url)`. Adding such a file from the editor, or through the MCP signed-URL upload, writes that notation. The editor's attach button no longer refuses files over 5 MB; it now follows the server's upload limit, as drag-and-drop and paste already did.

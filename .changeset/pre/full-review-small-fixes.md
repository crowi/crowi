---
"@crowi/api": patch
"@crowi/web": patch
---

Embedding an HTML file that starts with a comment works, reading a page section with a malformed page id answers "not found" instead of a server error, attachments served from storage without version support tell caches to check again before reuse, and the consent screen no longer says that an app with write access cannot read.

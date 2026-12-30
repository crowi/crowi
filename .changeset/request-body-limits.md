---
'@crowi/api': patch
---

The API now refuses an oversized request body with `413 REQUEST_TOO_LARGE` instead of loading it into memory: 64 KiB on the sign-in, OAuth, installer and invitation routes, and 32 MiB on the other routes. Attachment uploads keep their own limit (`CROWI_UPLOAD_MAX_BYTES`).

---
'@crowi/api': patch
---

Answer `400` with a `VALIDATION_ERROR` body when a request body cannot be read, such as malformed JSON. The API returned `500` and logged a server error for these client mistakes.

---
'@crowi/api': patch
---

Responses from the OAuth endpoints are now marked `Cache-Control: no-store`, so a proxy or browser does not keep the codes and tokens in them.

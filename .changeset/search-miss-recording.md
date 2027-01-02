---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
'@crowi/cli': patch
---

Administrators can turn on search recording (off by default) at `/admin/search-misses` to see which searches found nothing. Only the query text, result count, time and kind of client are kept, for 90 days by default, and searches made while still typing are not recorded. The CLI now sends a `crowi-cli/<version>` User-Agent.

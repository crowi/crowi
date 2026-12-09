---
'@crowi/api': patch
---

The server and the admin CLI now refuse to start on a database whose pages point to access policies while the authorization activation record is missing, and the permission backfill migration stops there without writing. The remedy shown when legacy data is loaded into a wiki installed with the new page permissions has been corrected.

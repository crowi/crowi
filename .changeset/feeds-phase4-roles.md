---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
"@crowi/web": patch
---

Customized feeds can now narrow authors by role on wikis that use page access policies, on the web, through the MCP feed tools and with `crowi feed --author-role`. Readers pick from their own roles (administrators on the web, or with a `roles:read` token, from every role); a role a reader cannot select is shown only as unavailable and the feed's results are marked as partially evaluated, and membership changes apply from the next read.

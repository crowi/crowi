---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/plugin-api': patch
'@crowi/plugin-renderer-katex': patch
'@crowi/plugin-slack': patch
---

Update the `hono` dependency to 4.13.28, which contains fixes for reported vulnerabilities in hono. Requests whose `Content-Type` names more than one media type are now rejected with `400` instead of being handled as if the body were empty.

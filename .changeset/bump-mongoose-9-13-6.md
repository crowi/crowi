---
"@crowi/api": patch
"@crowi/collab": patch
"@crowi/plugin-search-mongo": patch
---

Update the mongoose dependency to 9.13.6, which fixes a reported vulnerability in how it copies query and aggregate options (GHSA-5cx5-32j5-vrmm). Crowi never passes request data as those options.

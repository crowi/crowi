---
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
---

List everything under a path in one call: the MCP tool `crowi_list_pages` now accepts `path_prefix`, and `crowi ls --recursive <path>` prints every page under a path without page bodies. Rows of a `path_prefix` listing include `backlinkCount`, the number of backlinks from pages you can read.

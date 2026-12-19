---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/cli": minor
---

AI agents and scripts can read a long markdown page one section at a time. `crowi toc <path-or-id>` lists the page's headings with their anchorIds and `crowi section <path-or-id> <anchor>` prints just that section, and the MCP tools `crowi_get_toc` and `crowi_get_section` do the same, backed by the new `GET /pages/section` route. Both refuse artifact (HTML) pages with the new `PAGE_CONTENT_TYPE_UNSUPPORTED` error, and a missing anchor answers `PAGE_SECTION_NOT_FOUND`.

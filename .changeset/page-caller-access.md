---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/cli": minor
---

Page reads now state what the caller's own credential may do on each page: `GET /pages`, every row and the portal and content pages of `GET /pages/list`, each hit of `GET /search` and the page and portal of each `GET /pages/children` row carry `access` with the account's level (`accountLevel`), the level the credential's scopes reach (`effectiveLevel`) and six operations (read, comment, edit, revert, attachments, policy change). A row whose access cannot be evaluated answers `null`, meaning unknown, and the read itself never fails or loses rows because of it. The caller's own access summary and check now apply the credential's scopes too: `effectiveLevel` is the level this credential can use, the account's own level moves to `accountLevel`, `operations` lists what it may try, `canManage` keeps the account's manage, and a check of another user is marked `evaluation: target-account` with no operations. The MCP read tools and `crowi get --json` carry the same field; upgrade every api replica together, as a mixed fleet answers the summary's `effectiveLevel` with two meanings.

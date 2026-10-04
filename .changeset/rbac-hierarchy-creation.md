---
"@crowi/api-contract": major
"@crowi/api": major
"@crowi/web": minor
"@crowi/cli": minor
"@crowi/admin-cli": minor
---

Creating a page can now answer that it was accepted but not published yet. `POST /api/pages` and `POST /api/pages/drafts` return 202 `{ outcome: 'pending', pageId }` when the page was accepted but a permission change in progress kept it from publishing, and 409 with a fixed code when it can no longer publish where it was asked for (`CREATION_SCOPE_CHANGED`, `PATH_CONFLICT`, `CREATION_CANCELLED`). A pending creation is finished or cancelled by its id alone, without resending the body: `POST /api/pages/{pageId}/creation/resume` and `DELETE /api/pages/{pageId}/creation`, `crowi create --resume <pageId>` / `--cancel <pageId>`, the MCP `crowi_create_page` tool's `resumePageId` / `cancelCreationPageId`, and the draft editor's resume and cancel buttons. A successful create may return only the page id when the creator cannot read the page now. Administrators can resume or cancel any accepted creation from `/admin/access/creations/{pageId}`, and the access recovery report lists pending creations, held search work and a held permission gate.

A user's home page is no longer renamed out of the way when its path is taken: the account is activated regardless, and a home page that could not be created is shown as pending or blocked in the admin user list with a retry action.

Search index writes for a page are now queued per page. A write the search backend failed is held rather than retried on a timer; `crowi-admin rebuild search-work` lists held work, `--retry` processes what is owed, and `--repair --drained` or `--repair --isolated-index` resolves held work during a maintenance stop.

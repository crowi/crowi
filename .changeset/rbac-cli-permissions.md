---
"@crowi/api-contract": major
"@crowi/api": major
"@crowi/web": major
"@crowi/cli": minor
---

AI agents can now propose permission changes from the CLI and MCP: `crowi access plan` / `apply` / `status` and `crowi roles plan` preview and store a change proposal, and four MCP tools do the same. A person approves a proposal on the Web; neither the CLI nor MCP can approve, and `apply` exits non-zero until the execution has completed.

New read commands and tools show a page's access, Roles, Role members and your own Roles. They use three new explicit scopes, `page-access:propose`, `roles:read` and `roles:propose`, which existing tokens and the `read` / `write` umbrellas do not include, so log in again with all the scopes you need (MCP needs a new personal access token).

Breaking: a token can no longer change a page policy through the policy PUT/DELETE endpoints (403), and can no longer set a password or change an email address (403).

Renaming, moving, trashing, restoring and permanently deleting pages with a token, and their previews, still follow their existing strategy and confirmation rules. They are outside this approval flow and can still widen who can read a page or leave it without an administrator.

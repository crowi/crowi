---
"@crowi/api": major
"@crowi/api-contract": major
"@crowi/cli": major
---

API, CLI and MCP clients can see and work with the new page permissions. New routes under `/pages/{pageId}/access/*`, `/admin/roles`, `/admin/access/*`, `/me/roles` and `/access/me` serve the page Access panel, Role administration and your own Roles, and `GET /app/info` reports `authorityMode`. Page reads (`GET /pages`, `GET /pages/list`, `GET /pages/children`, `GET /search`) carry `access` for each page with your account's level, the level your credential's scopes reach and six operations (read, comment, edit, revert, attachments, policy change), or `null` when it is unknown; the MCP read tools and `crowi get --json` carry the same field. `GET /access/me`, `crowi access me` and the `crowi_get_my_access` MCP tool list your Roles, your level at the wiki default and the readable pages whose own policy names you, and `crowi whoami` and the `crowi_whoami` MCP tool report the credential the server saw.

Updating a page or restoring a revision you can read but not edit answers `403 PAGE_NOT_GRANTED` with `details.requiredLevel: "edit"`, a missing scope answers `403 INSUFFICIENT_SCOPE`, and the CLI and MCP tools show the required level. AI agents change permissions by proposal: `crowi access plan|apply|status|restore-plan`, `crowi roles plan` and matching MCP tools store a change that a person approves on the Web, using the new explicit scopes `page-access:propose`, `roles:read` and `roles:propose`, which existing tokens and the `read` / `write` umbrellas do not include, so log in again with every scope you need (MCP needs a new personal access token).

Moves, trash, restore and permanent delete gain preview routes (`/pages/move-preview`, `/pages/trash-preview`, `/pages/restore-preview`), optional `previewToken`, `strategy` and confirmation fields, `Idempotency-Key`, a `202 pending` answer and new 409 codes; `crowi mv` / `crowi rm` and the MCP tools take the same options. Page creation may answer `202 pending` and is resumed or cancelled by id (`crowi create --resume` / `--cancel`).

Breaking: `PUT /pages` no longer accepts `grant`, and create and update bodies reject unknown fields; `crowi update` / `crowi edit` and the MCP update tool send the body only. A token can no longer change a page policy, set a password or change an email. Under the new permissions `PUT /pages/grant` and a creation with a non-public grant answer `409 AUTHORIZATION_FROZEN`. Stop every API replica and start them on the same build when upgrading.

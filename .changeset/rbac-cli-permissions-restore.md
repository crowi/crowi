---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/cli": minor
---

A page permission change made by a completed plan can be restored with `crowi access restore-plan <operationId>` (preview with `--dry-run`) or the `crowi_preview_policy_restore` / `crowi_propose_policy_restore` MCP tools. A restore is a new plan that a person approves on the Web, and it is refused with `409 RESTORE_CONFLICT` when a page the original change re-pointed has since received another change (another policy installed, trashed, or moved out of the region); a change that slips in after approval fails the execution instead of restoring only part of the pages. An install that reused a retained policy (including the restore of an inherit change) cannot be restored with `422 RESTORE_UNAVAILABLE`, while the restore of a replace or an install can be restored again. Pages that joined the region after the original change follow the anchor and appear in the plan's diff and impact.

---
"@crowi/collab": minor
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/cli": patch
---

Writing to a page someone is editing no longer reloads their editor. When an AI agent (MCP), the CLI or the API updates such a page, only that change is merged into the document being edited, unsaved typing stays, and the result is saved as one revision. A change that overlaps unsaved edits is refused with the new 409 `PAGE_LIVE_EDIT_CONFLICT` (`crowi update --force` does not override it); since reading the page again does not show those edits, the error names the lines being edited and the revision they are numbered in (also in `details`), so the change can be sent again around them, and a change that was applied but could not be saved answers the new 503 `PAGE_LIVE_WRITE_NOT_SAVED`, which is safe to send again.

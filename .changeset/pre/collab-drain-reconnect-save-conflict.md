---
"@crowi/collab": patch
---

Fixed saving in the editor failing over and over with "external changes detected" after a page's body was updated from outside the editor (the REST API, the CLI or MCP) while someone had it open: an editor that reopened the page within a second or two of the update could not save until everyone had left the page.

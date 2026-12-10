---
"@crowi/collab": patch
---

Fixed realtime collaboration splitting a page into separate copies after it was renamed or its body was replaced outside the editor: the old document's late unload could remove the document that people who reopened the page were editing, so anyone joining afterwards no longer saw their edits live.

---
'@crowi/api': patch
---

Page results over MCP now carry their path and the available ids, content type and access in the text as well as in the structured data. AI clients that pass only the text to the model could not see the `revision_id` of a page they had read, so an update sent without it could silently overwrite an edit someone else had just made.

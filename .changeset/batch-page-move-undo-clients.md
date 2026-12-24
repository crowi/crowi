---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/cli': patch
---

Many pages can now be moved at once from AI tools and from the command line, and a finished batch move can be undone. MCP gains `crowi_batch_move` (preview and execute), `crowi_batch_move_status` and `crowi_batch_move_reverse`, and the CLI gains `crowi batch-move <file>`, which reads a CSV or JSON mapping table, previews it, asks for confirmation, and resumes a batch that did not finish. The new read-only route `GET /pages/batch-moves/{operationId}/reverse` returns, to the person who ran a finished batch, the mapping table that moves it back (at most 100 rows at a time); `crowi batch-move --reverse <operationId>` runs it.

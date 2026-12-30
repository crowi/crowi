---
'@crowi/api': patch
---

MCP listings, search results, path completions and operation previews now return page paths and snippets inside the same "data, not instructions" delimiters as page bodies. Their structured data, and that of the permission tools, carries the same `trust: "untrusted"` flag. New pages, drafts and renames refuse a path that contains a control character such as a line break; pages that already have one can still be read and renamed.

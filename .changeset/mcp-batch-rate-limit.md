---
'@crowi/api': patch
---

The per-user MCP rate limit now counts every message of a JSON-RPC batch. A batch used to count as a single call however many it carried.

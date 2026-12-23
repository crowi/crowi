---
"@crowi/api": patch
---

Update the MCP transport. Two responses of the `/mcp` endpoint change to follow the Streamable HTTP specification: a POST that carries only notifications is answered with `202` and an empty body (previously the body was `null`), and an unsupported `mcp-protocol-version` header is rejected with `400` instead of `404`.

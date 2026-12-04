---
"@crowi/api": patch
"@crowi/plugin-search-mongo": patch
---

Update dependencies that had reported vulnerabilities: `ws` to 8.23 (memory exhaustion from unbounded automatic pong replies, which applied to Crowi's real-time collaboration and notification sockets), `mongoose` to 9.13 (bypasses of `sanitizeProjection` and `sanitizeFilter`, which Crowi does not enable), and the transitive `dompurify` to 3.5 (a `SAFE_FOR_TEMPLATES` bypass; the diagram renderer does not turn that option on), `fast-xml-parser` to 5.12.1 (slow validation of crafted XML attributes) and `cross-spawn` to 7.1 (development tooling only).

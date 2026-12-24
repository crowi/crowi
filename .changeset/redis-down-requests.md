---
'@crowi/api': patch
---

While Redis is unreachable, uploads, preview, path completion and the per-page editor cap check respond instead of waiting for Redis to come back; rate limits and the cap are relaxed (or counted per instance) during the outage, as they already were when a Redis command failed.

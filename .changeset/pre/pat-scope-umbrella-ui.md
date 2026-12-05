---
"@crowi/web": patch
---

The personal access token dialog now shows what the `read` and `write` scopes cover: ticking one checks and locks every scope it includes (and a per-resource write locks the matching read), with a short description next to each. The token is created with only the scopes that are not already covered by another, so a `write` token lists `read` and `write` instead of a long list.

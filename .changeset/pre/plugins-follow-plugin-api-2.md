---
'@crowi/plugin-aws': patch
'@crowi/plugin-google': patch
'@crowi/plugin-mail-aws-ses': patch
'@crowi/plugin-mail-resend': patch
'@crowi/plugin-mail-smtp': patch
'@crowi/plugin-renderer-crowi-legacy': patch
'@crowi/plugin-renderer-katex': patch
'@crowi/plugin-renderer-mermaid': patch
'@crowi/plugin-renderer-plantuml': patch
'@crowi/plugin-search-elasticsearch': patch
'@crowi/plugin-search-mongo': patch
'@crowi/plugin-search-opensearch': patch
'@crowi/plugin-slack': patch
'@crowi/plugin-storage-aws-s3': patch
'@crowi/plugin-storage-gcs': patch
'@crowi/plugin-storage-local': patch
'@crowi/runner': patch
---

Depends on the 2.x `@crowi/plugin-api` (the range follows the version published with this release), which now shares Crowi's version, so a runner installs a single copy of the plugin SDK.

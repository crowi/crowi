---
'@crowi/admin-cli': patch
'@crowi/api': patch
'@crowi/import-contract': minor
'@crowi/plugin-api': patch
'@crowi/plugin-import-markdown': minor
---

`crowi-admin import prepare` gains `--report-out <file>`: however the extraction ends, it writes a diagnostic file that holds no content of the source (counts, fixed codes and words the source plugin declares), to send back yourself when reporting a problem. A source plugin reports what it does through `request.observe` and declares its words in `importer.observation`.

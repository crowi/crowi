---
"@crowi/plugin-api": patch
"@crowi/import-contract": minor
"@crowi/api": patch
---

A plugin can now declare a source importer (`CrowiPlugin.importer`), and `@crowi/import-contract` adds `prepareImport`, which runs that importer offline into a sealed bundle with durable checkpoints, resume and recovery of an interrupted seal.

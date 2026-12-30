---
'@crowi/admin-cli': patch
'@crowi/api': patch
'@crowi/import-contract': minor
---

`crowi-admin import` gains three commands that leave the target wiki alone: `import sources` lists the data sources the configured plugins offer, `import prepare` reads one into a sealed bundle (with resume of an interrupted read and recovery of an interrupted seal), and `import check` checks a bundle. They need no database. `@crowi/import-contract` exports `inspectImporter`, and a validation report now lists the decisions a new extraction needs.

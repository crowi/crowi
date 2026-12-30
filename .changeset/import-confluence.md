---
'@crowi/plugin-import-confluence': minor
'@crowi/api': patch
---

Add a Confluence Cloud source to the data import: the runner now includes `@crowi/plugin-import-confluence`, which `crowi-admin import prepare` can use to extract the current content of selected spaces or pages (hierarchy, authors, dates and attachments) into an import bundle. It is built from Atlassian's published API descriptions; it has not yet been checked against a real Confluence Cloud site, and `--report-out` records where a site differs.

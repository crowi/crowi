---
"@crowi/import-contract": minor
"@crowi/api": patch
"@crowi/api-contract": patch
"@crowi/web": patch
"@crowi/plugin-renderer-crowi-legacy": patch
---

The data import library can now list every destination of a page body — Markdown links, images and definitions, the URL attributes of HTML that the sanitizer keeps, wikilinks, raw-space links and mentions — with where each is written, classify each one as a source object, an external address or unresolved, and check that a revision's link records match its body exactly. The renderer's parser definition and Crowi's own text transforms moved into `@crowi/import-contract`, and the mdast to HAST conversion into `@crowi/api-contract`, so the listing and what a page shows cannot drift apart. Rendering is unchanged.

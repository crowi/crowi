---
"@crowi/import-contract": minor
---

Add `validateBundle` and `validateBundleCandidate`, which check a whole import bundle (references, revision history, permissions and coverage, diagnostics, extraction decisions and link destinations) before it is sealed and again when it is opened, and report identifiers and digests instead of content; two invented source adapters used only by the package's tests prepare bundles end to end.

---
"@crowi/import-contract": minor
---

The whole-bundle validation now allows a 512 MiB index by default (it was 64 MiB), so a wiki with thousands of pages can be checked; the writer's own limit is unchanged. Add `parseBoundedJson` and `guardBoundedJson`, which read JSON that another tool or a person wrote and refuse duplicate keys, deep nesting and oversized input before parsing it, and export `IndexBudget` and `indexEntryCharge`.

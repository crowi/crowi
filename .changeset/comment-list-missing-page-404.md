---
"@crowi/api": patch
---

Listing comments for a page_id that names no page now answers 404 PAGE_NOT_FOUND, the same as a page the caller cannot read, instead of 400.

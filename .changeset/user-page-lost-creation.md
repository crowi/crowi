---
'@crowi/api': patch
---

Fixed: when two server processes created the same missing user page at the same time, a creation that could never finish stayed in the admin recovery listing. It is now withdrawn once the user page exists.

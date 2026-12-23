---
'@crowi/api': patch
---

Stop writing password hashes to the debug log. With `DEBUG` set to include `crowi:models:user`, signing in with a password still stored in the Crowi 1.x format logged the stored hash and the hash of the submitted password. If you have run with that setting, treat those logs as sensitive.

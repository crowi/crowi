---
'@crowi/api': patch
'@crowi/admin-cli': patch
---

Add `crowi-admin mfa disable`, the operator's way back into an account locked out of two-factor authentication: it removes the second factor of one account and ends all of that account's sessions and API credentials, runs while the api is up, and works even when `CROWI_ENCRYPTION_KEY` was lost or changed.

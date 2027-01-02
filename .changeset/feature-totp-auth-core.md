---
'@crowi/api': patch
---

Server-side groundwork for two-factor authentication (TOTP). Nothing changes for users yet. On the first start after upgrading, a boot migration adds two counters to every user document. TOTP secrets will be encrypted with a key derived from `CROWI_ENCRYPTION_KEY`: once any account has two-factor enabled, do not remove, change or rotate that key, because `/admin/crypto/reencrypt` does not re-encrypt TOTP secrets.

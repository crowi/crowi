---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/admin-cli': minor
'@crowi/web': minor
---

Passkeys (server side, no screens yet): accounts with a local password can register up to ten passkeys after confirming their password (and second factor) or an existing passkey, and sign in with a passkey alone. Password resets, the administrator reset link and `crowi-admin mfa disable` also remove passkeys, and `crowi-admin mfa purge-passkeys` removes them all before going back to an older build. Passkeys need an https public web URL with a DNS host name; stop every replica while upgrading so no old build is left serving.

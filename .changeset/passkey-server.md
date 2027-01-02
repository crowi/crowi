---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/admin-cli': minor
'@crowi/web': minor
---

Passkeys: accounts with a local password can add up to ten passkeys in Settings (after confirming their password and second factor, or an existing passkey), rename and remove them, and sign in with a passkey alone from the sign-in screen or when a session expires while editing, by button or, in browsers that support it, from the autofill suggestions of the email field. Password resets, the administrator reset link and `crowi-admin mfa disable` also remove passkeys, and `crowi-admin mfa purge-passkeys` removes them all before going back to an older build. Passkeys need an https public web URL with a DNS host name; stop every replica while upgrading so no old build is left serving, and reload tabs that were open before the upgrade.

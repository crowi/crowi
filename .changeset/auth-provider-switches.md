---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
---

Administrators can switch each external sign-in account on or off on the Authentication page without deleting its client secret, and can limit registration to external accounts. The page also lists a Passkey row when the wiki can use passkeys. Two settings left over from v1 (requiring an external login and disabling password sign-in) are no longer read, so account unlinking and passkeys work on migrated databases that had them on.

---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Administrators can limit password sign-in to administrators, on the Authentication page. Other people sign in with an external account or a passkey; someone who has neither signs in with their password once and can do nothing but set one up (registration is fixed to external accounts while this is on). Existing sessions and tokens keep working. Stop every api replica before starting this version.

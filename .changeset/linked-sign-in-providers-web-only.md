---
'@crowi/api': patch
'@crowi/api-contract': patch
---

`GET /api/auth/providers/identities`, which lists the sign-in providers linked to an account, now answers only a web session. Personal access tokens and OAuth access tokens get `403`, like the other linked-account routes.

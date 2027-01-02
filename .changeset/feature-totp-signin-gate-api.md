---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Sign-in now asks accounts with two-factor authentication for their second factor: password sign-in, password reset, account activation and invite acceptance answer `202` with a challenge that `POST /auth/two-factor/verify` completes, and a password reset changes nothing until the second factor succeeds. Activation and invite links work exactly once, and an already-used activation link answers `409`. Administrators can list trusted reverse proxy addresses under Security settings to add a per-IP limit on verification attempts. Upgrading signs every web session out once when its access token expires. When an administrator changes a user's email address, that user is signed out of the web and signs in again (personal access tokens and OAuth connections keep working). Signing in needs no new configuration; to use two-factor authentication, the reverse proxy must pass the original `Host` header to the api (nginx: `proxy_set_header Host $http_host;`) or `CLIENT_URL` must be the public web origin, and in production the site must be served over HTTPS.

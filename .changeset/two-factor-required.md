---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
'@crowi/admin-cli': patch
---

Administrators can require two-step verification for everyone who signs in with a password, on the Authentication page. People who have not set it up can do nothing else until they do (an open editor asks for it in a dialog and keeps the text), it cannot be turned off while required (the authenticator app can still be set up again), and passkey and external sign-ins, access tokens, OAuth, the CLI and MCP are not affected. If nobody can reach the setting, `crowi-admin mfa require-off` switches it off; restart every api process afterwards.

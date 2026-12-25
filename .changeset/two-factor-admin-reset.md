---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Administrators can now remove a user's two-factor authentication and passkeys from the admin user list, which also shows each account's second factors. The action needs a sign-in within the last 5 minutes, is recorded with a reason, signs the user out everywhere and mails them a notice. Accounts that use two-factor authentication or a passkey now also need a sign-in within the last 5 minutes to create a personal access token.

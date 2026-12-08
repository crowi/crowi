---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

An administrator's password reset now mails the user a reset link, signs them out and disables their current password; no screen shows an administrator a password any more, including when unlinking an external account. Invitations are always mailed. Password resets and invitations now require mail to be configured. An administrator cannot reset their own password from the user list, and a reset is refused while `CLIENT_URL` is not set. Sending a reset link, unlinking an external account, changing a user's email address and cancelling a pending page creation are recorded in the administrator audit history.

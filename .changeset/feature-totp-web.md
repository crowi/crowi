---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Turn on two-step verification from your account settings: enroll an authenticator app by QR code or manual key, save ten one-time backup codes, make new ones, or turn it off again. Every password sign-in screen asks for the code when it is on. The account settings need a web session and an allowed request origin (HTTPS in production). With it on, linking an external sign-in account also asks for the current password and a code.

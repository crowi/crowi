---
'@crowi/api': patch
'@crowi/api-contract': patch
---

The iOS app can now ask for the "propose page access changes" permission (`page-access:propose`) through the consent screen, so page managers can propose permission changes from the app and approve them in the in-app browser. The permission is only granted when the user allows it on the consent screen, and the server advertises it through `capabilities` in `GET /app/info`.

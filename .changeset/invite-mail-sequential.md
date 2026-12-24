---
'@crowi/api': patch
---

Inviting many users at once now sends the invitation mails one at a time, so fewer are lost to the mail provider's rate or connection limits, and the log reports how many failed to send.

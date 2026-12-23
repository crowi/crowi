---
'@crowi/api': patch
---

Send a valid `Content-Disposition` header for attachments whose file name contains `'`, `(`, `)` or `*`. Such names could be dropped or cut by strict clients when an attachment was opened.

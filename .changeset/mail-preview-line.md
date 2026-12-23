---
"@crowi/api": patch
---
Emails sent by Crowi (invitations, password resets, email confirmations and the other built-in messages) now carry their preview line, the short text many mail apps show next to the subject in the inbox. It was always left empty, so mail apps showed the start of the message body or nothing instead. The HTML title is filled with the subject as well.

---
"@crowi/api": patch
---

Security: values inserted into notification emails, such as a newly registered user's name in the mail sent to administrators, are now escaped, so they always show as plain text and can no longer add links, images or buttons to the email.

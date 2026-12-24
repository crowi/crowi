---
"@crowi/api": patch
---

Build the HTML of built-in mails without mjml. mjml and the packages it brought in are no longer installed, which also clears the dependency advisory reports about packages that could not be upgraded while mjml needed them. Mails look the same, except that opening one no longer loads a web font from Google Fonts.

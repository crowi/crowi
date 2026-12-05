---
"@crowi/api": patch
---

Move the transitive `glob` to 14.0.7, which fixes an advisory where `ignore` patterns lacked the brace-expansion limit applied to search patterns. Crowi pulls `glob` in only through the email template library's formatter, which uses it in its command-line tool and not when Crowi renders mail.

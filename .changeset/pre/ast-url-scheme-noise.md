---
'@crowi/api': patch
---

The rendered page tree returned to API clients and the iOS app no longer lets a link or image keep a `javascript:` URL hidden behind a tab, a newline or a leading control character, and no longer treats a backslash-prefixed host as a relative link. Such links are replaced with `#`, as other disallowed links already were. The web app was not affected.

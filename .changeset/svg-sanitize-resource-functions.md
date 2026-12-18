---
'@crowi/api': patch
'@crowi/plugin-api': patch
---

SVG sanitization (diagrams and plugin images) now removes any external resource reference it cannot verify as a local `#id` fragment, including quoted `url(...)` values containing `)` or the other quote, and `image-set()`, `image()`, `cross-fade()` and `src()` in `<style>` text. `@import` written in pieces or behind escaped backslashes in `<style>` text is also neutralised.

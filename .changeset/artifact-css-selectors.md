---
'@crowi/api': patch
---

An HTML artifact page can now use the CSS that Tailwind CSS and most current tools generate: `:not()`, `:has()`, `:is()`, `:where()`, `:nth-child()` and similar functions in selectors, and font names in quotes as a `var()` fallback. Such a page used to be refused when it was saved.

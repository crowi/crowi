---
"@crowi/web": patch
---

Page bodies are now shown through a closed HTML policy and inside an isolated box, so that someone who can edit a page cannot use its content to run code, submit forms, steal focus, or cover or imitate the page's own controls for the people who read and manage it. The same policy applies to every place a body appears: the page, its history, portals, user pages, the editor preview, and enlarged tables and diagrams.

What changes for authors: raw HTML forms, buttons, inputs, scripts, `<style>` blocks, iframes and other active embeds are no longer rendered, and only a fixed set of classes and simple inline styles (colours, text alignment, bounded sizes and borders) is kept — positioning, z-index, transforms, `url()` and custom properties are dropped. Inline SVG is now shown as an image, so links inside an SVG diagram (for example PlantUML links) are no longer clickable; write the link as a normal Markdown link instead. Ordinary links, images, tables, headings and their anchors, footnotes, task lists, KaTeX math, Mermaid and PlantUML diagrams, link cards and mentions look and behave as before. Nothing stored is changed: the original Markdown is kept as written and can be corrected from the editor.

When upgrading, stop the API and web servers, deploy the same release of both, start them again, and ask users to reload any open tabs; a tab still running the previous web build is not covered by these protections. If you need to roll back, do it before enabling the model-based page permissions, and never roll back only the web app after enabling them.

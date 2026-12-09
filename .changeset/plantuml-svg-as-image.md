---
"@crowi/plugin-renderer-plantuml": patch
"@crowi/plugin-api": patch
"@crowi/api": patch
---

Security: PlantUML SVG diagrams are now embedded as images, the same way Mermaid diagrams are. Links inside a diagram are no longer clickable, and its text can no longer be selected or found with in-page search. The SVG sanitizer no longer keeps comments. Existing pages show the new form the next time they are opened; `crowi-admin rebuild rendered-ast` also updates the stored copies.

---
'@crowi/plugin-renderer-mermaid': patch
'@crowi/api': patch
---

Fix Mermaid diagrams that lost part of their look. Actor names in sequence diagrams are centred in their box, and a long note over several actors stays inside its box. Colors set with `style` and `classDef`, pie chart legends, journey section titles and C4 diagrams are drawn as written. Pages that already contain a diagram pick this up the next time they are saved.

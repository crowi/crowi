---
'@crowi/plugin-renderer-mermaid': patch
'@crowi/api': patch
---

Fix misplaced and clipped text in Mermaid diagrams. Labels on arrows now sit on their background, boxes grow to fit labels with several lines, and long Japanese, Chinese and Korean labels wrap inside their box. Pages that already contain a diagram pick this up the next time they are saved.

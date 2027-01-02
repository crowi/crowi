---
'@crowi/collab': patch
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.15. Editing together on deployments with several servers is more reliable: a page's old text no longer mixes into a new one, unsaved edits survive when one server goes down, and a save goes through after someone on another server has saved. The editor opens with the page's text while Redis is unreachable. Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused, Mermaid diagrams keep their styles, and pages no longer stay hidden after an upgrade when the search server briefly refused the index mapping.

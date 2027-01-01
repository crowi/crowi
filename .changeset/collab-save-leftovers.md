---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed a save that could leave the page's stored draft empty when someone else had deleted all of the text without saving, and a save that did not go through leaving an extra entry in the page history.

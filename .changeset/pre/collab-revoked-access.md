---
"@crowi/api": patch
"@crowi/collab": patch
---

Changing a page's visibility now ends the real-time editing session of anyone it shuts out. Previously a user who lost access could keep editing the page, and keep receiving other people's edits, through the collaborative editor for a while afterwards.

---
'@crowi/collab': patch
'@crowi/api': patch
---

Fixed a page's text appearing twice in the editor. It happened on a page that had not been edited in the editor since it was created or last changed elsewhere, when the connection was re-established or two people opened it on different servers. Edits made shortly before a server restart on such a page are also no longer left out. An editor that is open during the upgrade can still show it once, so ask people to close the editor before you upgrade.

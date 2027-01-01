---
'@crowi/collab': patch
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.14. Edits made together in the editor are no longer lost: an edit made just before closing the tab, just before a restart, or recovered after the server was killed now stays in the stored draft, and a page's text no longer appears twice. The server keeps running when Redis is unreachable or the database fails to record an edit while someone is typing. An editor that is open during the upgrade can still show the text twice once, so ask people to close the editor before you upgrade. Closing a dialog with the keyboard returns the focus to the button that opened it, a page's visibility can be changed with the Enter key again, and a user page creation that could never finish no longer stays in the admin recovery listing.

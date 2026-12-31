---
'@crowi/api': patch
'@crowi/admin-cli': patch
'@crowi/web': patch
---

Fixed: on a wiki installed with 2.0 or later, one page that had lost its access policy kept both the server and `crowi-admin access-repair` from starting, so it could not be repaired. `crowi-admin access-repair` now starts in that state, and the startup error names the pages and says how to repair them. A proposed permission change that fails because of such a page now says so as well. The repair no longer connects such a page to the permissions above it when the page still has permissions of its own, which could have made a private page visible.

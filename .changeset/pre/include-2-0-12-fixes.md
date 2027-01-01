---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.12. Moving pages together with their sub-pages is much faster, and a move interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending. Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes. The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` shows how many active users can read the page under each target and whether it is readable through a link share, and names the policy of the page itself when it is too broken to be offered.

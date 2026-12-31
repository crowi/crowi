---
'@crowi/api': patch
'@crowi/web': patch
---

You can now always manage your own user page (`/user/<username>`) and every page below it, even when the wiki-wide default permissions are narrowed. Where no individual permission is set there, other people keep getting exactly the default permissions. This also applies to the user pages you already have: after upgrading, the server updates them in the background once it is running, keeping the individual permissions set on them.

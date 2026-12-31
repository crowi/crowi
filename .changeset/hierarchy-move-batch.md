---
'@crowi/api': patch
---

Moving pages together with their sub-pages is much faster: the move now works 100 pages at a time, and its preview reads pages in groups. When a page with its own permissions is moved, trashed or restored, updating which permissions the other pages follow is also batched. A move of a page with its sub-pages interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending, and a resumed move or trash no longer rewrites the path of the redirect it left behind.

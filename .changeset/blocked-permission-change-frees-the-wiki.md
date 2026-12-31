---
'@crowi/api': patch
'@crowi/api-contract': patch
'@crowi/web': patch
---

Fixed: when the permission information of a single page was broken, changing permissions above it could leave page creation, moves and permission changes stopped across the whole wiki. Such a change now fails on its own and changes nothing, and "Permission data that needs attention" under Admin > Access shows the page to repair.

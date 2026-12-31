---
'@crowi/api': patch
'@crowi/api-contract': patch
---

The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` now shows, for each target, how many active users can read the page under it, how many of them cannot under the other target, and whether it is readable through a link share. `evidence.unusableOwnPolicyId` names the policy of the page itself when it is too broken to be offered, so that it can be repaired first. The upgrade guide says how to choose between the two targets.

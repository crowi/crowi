---
"@crowi/api-contract": minor
"@crowi/api": minor
"@crowi/web": patch
---

The page permission panel now opens in a wider side sheet, and its rows lay out on one line from small screens up (on a phone the target sits under the type and level). A role entry is chosen by name from the roles you belong to, served by the new `GET /me/roles`, which returns only the signed-in user's own active roles. `GET /pages/{pageId}/access/policy` now includes `roleNames`, the names of the active roles bound in that policy or the one a removal would fall back to, so a bound role you do not belong to is still shown by name with its level editable and the entry removable; a role that is inactive or deleted shows as an unknown role with its id. The user search used here and on the admin Roles and Access pages is now a dropdown list under the field that overlays the page, shows each user's avatar, name and username, works with the arrow keys, Enter and Escape, and closes on a pick or a click elsewhere; a chosen user is shown on one line with a way to choose again. Discarding an edit is now a small link under Save, on the panel and on the admin Access page.

---
"@crowi/web": patch
---

Users for page permissions are now chosen by searching instead of pasting a user ID. Adding a member on the admin Roles page and adding a user entry to the wiki-wide default permissions on the admin Access page search the admin user list by name, username or email; the page permission panel searches the member directory by name or username. Results show the avatar, name and username (and email on the admin pages), and a user who is already listed is marked and cannot be picked twice. Existing user entries are shown by name, and an ID that cannot be matched to a user is shown as an unknown user and stays editable and removable.

On the admin Roles page the whole Role row now opens the Role, with a hover state, a trailing arrow and the open Role marked as selected. The member list shows names without IDs, a refused member add explains why next to the add form (for example an unknown user, an existing member or a user at the Role limit), and the usage section lists the pages and the wiki-wide default permissions that give the Role a permission and at what level, warning only when an entry cannot be read. The external identity mapping section is no longer shown, since nothing uses those mappings yet.

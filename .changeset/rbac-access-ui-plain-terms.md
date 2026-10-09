---
"@crowi/web": patch
---

A wiki that still uses the legacy visibility settings no longer shows the page access entry: the page header has no access button and the editor's page settings drawer has no access section until the wiki switches to the new page permissions, instead of a notice that only said the setting was not available yet.

The admin Access page now describes its contents in plain terms. The default permissions for the whole wiki are listed as who (Everyone, a Role picked by name, a user, or anyone with the link) and what they can do, with matching control heights; the internal revision and health lines are gone, and an unreadable setting shows a warning instead. The permission change history names each change and the Role it concerns and says when there are none, and the list of permission data that needs attention shows one line when nothing needs attention and otherwise lists only the categories that have rows.

The admin breadcrumb now names the Access and Roles pages instead of showing their URL slugs, and the Roles page no longer says that attaching Roles to page permissions arrives in a later release.

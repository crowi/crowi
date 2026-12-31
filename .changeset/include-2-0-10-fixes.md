---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/cli': patch
'@crowi/admin-cli': patch
---

Includes everything released in 2.0.10. You can now always manage your own user page and every page below it, even when the wiki-wide default permissions are narrowed; after upgrading, the server updates existing user pages in the background. A single page with broken permission information no longer stops page creation, moves and permission changes across the whole wiki, and `crowi-admin access-repair` now starts on a wiki with a page that lost its access policy. The user page of an account activated during a large permission change is now finished by the server, running a CLI command again with the `--idempotency-key` it printed no longer fails now and then, and `ws` is updated to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it. Update if your server can be reached by people you do not trust.

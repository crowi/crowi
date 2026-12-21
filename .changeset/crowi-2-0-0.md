---
"@crowi/api": major
---

The first stable release of Crowi 2: a self-hosted Markdown wiki for people and AI, rebuilt on a new API and web app.

**What you get**

- **Write together.** Several people can edit a page at once, and you can see who is viewing it.
- **Connect your AI tools.** Claude Code, Codex and other AI tools search, read and update the wiki through the built-in MCP server or the `crowi` command, within the permissions of the person who issued the token.
- **Page permissions.** Roles, users and everyone get their own level on a page, and pages below it without their own settings follow.
- **HTML pages.** Publish a whole HTML document, such as a chart or slides made by an AI tool, as a page. An administrator turns this on first: https://crowi.wiki/en/docs/operations/configuration.
- **History.** Page versions, moves and permission changes are recorded, and you can compare versions and go back.
- **Plugins.** Storage, search, email, sign-in and extra markup are npm packages you choose, and the stable parts of the plugin API stay compatible throughout 2.x.
- **One version number.** The `crowi` and `crowi-admin` commands now carry the same version as the server.

**Upgrading from Crowi 1.x**

Existing pages, revisions, users and comments carry over. Take a backup, rehearse on a copy of your data, and follow the guide: https://crowi.wiki/en/docs/operations/upgrading-from-v1. `SECRET_TOKEN` is required, storage and mail credentials are entered again in the plugin settings, and two data migrations must be applied before the server starts. The previous visibility settings stay in effect until an administrator turns on page permissions.

**Upgrading from a 2.0 release candidate**

Take a backup, stop every api replica, move the api and web images to 2.0.0, and start them together, as described in https://crowi.wiki/en/docs/operations/upgrade. The latest release candidate needs no version-specific steps; from an earlier one, read the notes on that page first.

Only the latest minor version is supported: once 2.1 is out, fixes go to 2.1.x. The changes made during the prereleases are listed under each `2.0.0-rc` and `2.0.0-alpha` version in the package changelogs.

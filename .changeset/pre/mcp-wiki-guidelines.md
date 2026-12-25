---
"@crowi/api-contract": minor
"@crowi/cli": minor
---

Administrators can now set the wiki's page-organization guidelines (where and under what names pages are created) from the new "Page guidelines" admin screen. AI assistants connected through MCP receive them when they connect and can re-read them with the new `crowi_get_wiki_guidelines` tool, and `crowi guidelines` prints them in the CLI. A wiki that has not set any keeps the built-in default.

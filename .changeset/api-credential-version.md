---
'@crowi/api': patch
'@crowi/api-contract': patch
---

Each user now has an API credential version that all of their personal access tokens and OAuth grants are checked against. A password reset raises it, so OAuth access tokens that were already issued, outstanding signed upload URLs and pending access-change proposals made with a token stop working immediately instead of living until they expire. Upgrading needs one maintenance step: stop the api, run `crowi-admin migrate apply --id api-credential-version`, then start it again. Existing CLI, MCP and access tokens stay signed in.

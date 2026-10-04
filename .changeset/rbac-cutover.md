---
"@crowi/api": minor
"@crowi/plugin-api": minor
"@crowi/admin-cli": minor
"@crowi/api-contract": patch
"@crowi/plugin-search-elasticsearch": patch
"@crowi/plugin-search-opensearch": patch
"@crowi/plugin-slack": patch
"@crowi/web": patch
---

Operators can now move a wiki from the legacy page visibility to the page access policies: in a stopped maintenance window, five migrations applied by id carry every page's visibility over to a policy and every link participant over to a link claim, compare the old and new decisions while the servers run (logging only the differences), freeze legacy visibility changes, record a reconciliation taken after a full search rebuild, and switch the authority once the model-authority stage is on; the new `crowi-admin access` commands finish leftover work, cancel a stuck page creation, confirm pages that would be left without a manager and roll a compare or frozen cutover back to legacy. After the switch every read, list, search, notification and edit follows the page's policy, `PUT /pages/grant` and a creation with a non-public grant answer 409 `AUTHORIZATION_FROZEN`, a plugin's `ctx.model('Page')` is a view that refuses generic writes and the new `ctx.pageAccess.isReadableByEveryone` tells whether every signed-in user may read a page, and Slack unfurls show a page's excerpt only when everyone may read it. The Elasticsearch and OpenSearch rebuilds now refuse to switch the alias unless every document was acknowledged and the new index refreshed.

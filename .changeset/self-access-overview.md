---
"@crowi/api": minor
"@crowi/api-contract": minor
"@crowi/cli": minor
---

You can now see your own Roles and permissions in one place. `GET /api/access/me`, `crowi access me` and the new `crowi_get_my_access` MCP tool return your explicit and implicit Roles, your permission at the wiki default, and the readable pages whose own policy names you or one of your Roles, with the policy's stored level, your account's level and the level your current credential can use shown separately. `crowi whoami` and the new `crowi_whoami` MCP tool now report the kind and scopes of the credential the server authenticated, and `crowi me roles` no longer needs the `profile:read` scope.

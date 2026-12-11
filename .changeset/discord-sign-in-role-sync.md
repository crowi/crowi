---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
'@crowi/plugin-api': minor
'@crowi/plugin-discord': minor
---

Add sign-in with Discord, as a plugin. Enable `@crowi/plugin-discord` in your runner project and enter your Discord application's client ID and secret and your server's ID on the admin plugin screen; members of that Discord server can then sign in, while people outside it, or still in its membership screening, are refused with the usual sign-in error. Administrators can also limit sign-in and sign-up to members who hold at least one of a list of Discord roles. Each Discord sign-in reports the member's Discord role IDs, and Crowi keeps membership of every Role an administrator has mapped to a Discord role in step with them, with the same revocation, audit trail and collaboration disconnect as an administrator's change; a Role managed this way can no longer have members added or removed by hand. With the application's bot token set, administrators can also pick the required roles by their Discord names, and use "Sync now" to re-read the Discord roles of everyone who has linked an account and apply them to Role membership without waiting for the next sign-in. Saving the plugin settings checks that Discord accepts the client ID and secret. An email address is used only when Discord reports it as verified, and an account with the same email is never linked automatically. No new environment variable is needed, and the client secret is encrypted at rest when an encryption key is set.

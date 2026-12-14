# RFC-0028: Discord sign-in and external role sync

- **Status**: Draft
- **Created**: 2026-12-09
- **Depends on**:
  - RFC-0014 (Authentication Provider Plugin Architecture) — the `oauth2` driver kind (§3), the core-owned callback flow (§5), explicit account linking (§5.4), `UserIdentity` and the refresh-token decision (§7, §13), the plugin config namespace (§8), and the ban on email-match auto-linking (§11, A-2).
  - RFC-0026 (Page role-based access control) — Roles, memberships, the authorization generation and collab revocation (§9, §12), the audit trail (§11), the relationship between a Role and an external group (§19 OQ-1), and the relation-shaped persistence preference (§5).
- **Related**:
  - RFC-0001 (Plugin Architecture) — `registerAuth`, `configSchema` and `@sensitive`. The rule that plugins cannot reach authorization models is not in RFC-0001; it lives in code (`packages/api/src/plugin/plugin-context.ts:134-147`) and arrives with RFC-0026.
  - RFC-0013 (Slack Plugin) — the vendor-plugin pattern, and the decision not to build a shared chat-platform abstraction.
  - RFC-0025 (Structured Logging) — the log records that carry refused and failed sync changes.

## §0 Summary

Crowi gains a Discord sign-in and a way to keep Crowi Role membership in step with a person's Discord roles in one configured Discord server (a "guild").

Two pieces carry the feature. A thin `@crowi/plugin-discord` registers an `oauth2` auth driver. Its `fetchProfile` uses the signing-in person's own access token to read their member record in the configured guild, and reports the member's Discord role IDs through a new optional field, `AuthProfile.externalRoles`. A person who is not a member of the guild is refused. A generic core service, the external role sync, then reconciles that user's membership of every Crowi Role that an administrator has mapped to a Discord role, using the existing `RoleExternalKey` store. The sync runs in the sign-in callback after the user is resolved and before the session handoff. It changes membership by driving the existing single-Role membership operation once per difference, so each change advances the authorization generation, leaves one audit event and queues the collaboration disconnect through the same obligation machinery as an administrator's change. An operation that does not settle as succeeded is logged with its operation ID and left to the administrator's existing sweep and recovery tools (§7.3); the session is not held back for it.

Three decisions shape the design:

1. **The seam is generic, the plugin is thin.** The plugin never names a Crowi Role and never writes membership. Core fixes the provider namespace to the driver's registered name, so a plugin can only speak for its own provider. A later identity source (another OAuth provider's groups, an OIDC groups claim) reuses the `externalRoles` field and the service; the guild-leave rejection (`notAMember`, §5.2) is a later, conditional addition for `oauth2` drivers (§15 phase 2b).
2. **Ownership is per Role.** A Role that is mapped by a role-syncing provider is owned by that provider; administrators cannot add or remove its members by hand. Mixing manual and synced members means using two Roles. This avoids a third membership record that every write path would have to keep consistent.
3. **Sync runs only on events that pass through Crowi.** The triggers are exactly: a successful Discord sign-in (§7.1), completion of a registration that started with Discord (§7.5), an unlink of the Discord identity by the user or an administrator (§7.7), once OQ-13 is confirmed, a Discord sign-in refused because the person left the guild (§7.4), and an administrator pressing "sync now" (§7.8). There is no gateway connection, no scheduler, no stored user token and no new environment variable; the only Discord credential besides the OAuth client is an optional bot token used by "sync now" and the setup check. A person who leaves the guild or loses a Discord role keeps their Crowi sessions and Roles until one of those events happens, and a session that keeps refreshing never needs one. This RFC states that window and the administrator's remedies.

## §1 Motivation

Communities that already organize themselves in a Discord server want two things from Crowi: let server members sign in without creating a separate password, and let the server's role structure decide who can see which Pages. RFC-0014 provides the federated sign-in skeleton and RFC-0026 provides Roles whose membership decides page access, but nothing connects them.

Today the pieces stop short in four places:

- **No Discord driver.** Discord is a plain OAuth 2.0 provider (no OIDC `id_token`), so it fits the `oauth2` driver kind (`packages/plugin-api/src/registries/auth.ts:84`), but no plugin registers it.
- **The mapping store has no reader and no editor.** `RoleExternalKey` maps `(provider, externalId)` to a Role (`packages/api/src/models/role-external-key.ts:8-45`), and administrators can set, unset and list mappings through the API (`packages/api/src/hono/handlers/admin/roles.ts:241-245`). Nothing in `packages/api/src` reads a mapping to produce a membership, and `packages/web` has no mapping editor: the only trace of external keys there is the audit-kind labels (`packages/web/src/app/(admin)/admin/access/page.tsx:310-311`). RFC-0026 §19 OQ-1 already states the intended meaning: an externally synchronised Role only says who belongs to a group, while the authority it carries stays under local control.
- **There is no channel for roles and no writer.** `AuthProfile` carries identity fields and a free-form `extra`, but `extra` is consumed in exactly one place (`packages/api/src/hono/handlers/federated-auth.ts:373`, forwarding the OIDC mapping) and is never persisted. Plugins also cannot write membership: `ctx.model()` refuses every authorization model (`packages/api/src/plugin/plugin-context.ts:141-147`, list in `packages/api/src/plugin/authorization-models.ts:12-23`), and the plugin event set has no sign-in event (`packages/plugin-api/src/events.ts`).
- **A rejected sign-in runs nothing.** A `fetchProfile` refusal collapses into the fixed `profile_rejected` error and returns before any user is resolved (`federated-auth.ts:353`, `:407`, `:415`). A person who has left the guild therefore reaches no code that could revoke what they hold.

Membership writes also have properties a naive implementation would lose. The source of truth for a user's Roles is `UserAuthorizationState.roleIds`, written with a compare-and-set (`compareAndSetRoleIds`, `packages/api/src/models/user-authorization-state.ts:477`); `RoleMembership` is a derived relation reconciled from it. The compare-and-set has exactly two shapes: an add whose next set must be a superset of the current one, and a removal of exactly one Role gated by a manager-loss assessment for that Role (`RoleIdsCasInput`, `user-authorization-state.ts:160-170`). Removal must advance the authorization generation and end active collaboration connections (RFC-0026 §9, §12). A user may hold at most 64 Roles (`MAX_ROLES_PER_USER`, `user-authorization-state.ts:27`), and the last manager of a policy must not be removed by an automated path (`assessManagerLoss`, `user-authorization-state.ts:270`). A sync has to honour all of this.

## §2 Goals and non-goals

### §2.1 Goals

- A member of the configured guild can sign in with Discord; a non-member, or a member who has not finished the server's membership screening, cannot.
- An administrator can further restrict sign-in and sign-up to guild members who hold at least one of a configured set of Discord roles (for example only staff and founders of a community server). With no role configured, every member of the guild may sign in.
- An administrator can check that the Discord setup is correct without waiting for someone's sign-in to fail (§6.1).
- After a Discord sign-in, the user belongs to exactly those mapped Roles whose Discord role they hold, and to no other Role owned by the Discord provider.
- A Discord-driven membership change has the same revocation strength as an administrator's: the same generation advance, the same disconnect obligation, one audit event per actual change.
- A plugin can assert roles only under its own provider name and can never name a Crowi Role.
- No new environment variable, no stored user token, no gateway connection and no scheduler. Guild ID, OAuth credentials and the optional bot token live in the plugin config namespace and are edited at `/admin/plugins`.
- An administrator can apply Discord-side changes (a role taken away, a person who left) to every linked user at once, without waiting for each person's next sign-in (§7.8).
- The core seam is provider-agnostic: a second identity source (an `oauth2` or an `oidc` driver) can report `externalRoles` without core changes. Reporting a departure (`notAMember`, §5.2) is added later for `oauth2` drivers only if OQ-13 is confirmed.

### §2.2 Non-goals

- **Automatic removal.** Reflecting a Discord-side change by itself, through gateway events or a periodic job, is out of scope (§14.3). The administrator triggers it with "sync now" (§7.8).
- **A Discord messaging or notification integration.** RFC-0013 rejects a shared chat-platform abstraction as premature; this RFC adds none.
- **Permission levels from Discord.** A synced Role only states who belongs. What it may do on a Page is decided by local policy bindings (RFC-0026 §19 OQ-1).
- **Syncing from the link flow.** Linking a Discord identity to an existing account (RFC-0014 §5.4) attaches the identity and nothing else; membership changes only on the triggers listed in §0.
- **Per-membership provenance.** Mixing manual and synced members inside one Role is not supported (§14.1).
- **Atomic multi-Role application.** A sync applies its changes one Role at a time and a later sign-in converges (§7.2).

## §3 Terminology

- **Guild**: the one Discord server the plugin is configured for.
- **Member record**: the guild-member object Discord returns for the signing-in user, including the list of role IDs the user holds in that guild.
- **External role**: a role in the identity provider, identified to Crowi only by an opaque string ID (`externalId`).
- **Mapping**: one `RoleExternalKey` row, `(provider, externalId) -> Crowi Role`, with an optional display label.
- **Role-syncing provider**: an auth driver that is currently registered and declares that it reports external roles (§5.3).
- **Owned Role**: a Role that has at least one mapping whose provider is a role-syncing provider. It is owned by that provider. A Role whose mappings name more than one role-syncing provider is **conflicted**, not owned (§8.2).
- **Sync**: the reconciliation, for one user at one sign-in, of the user's membership of every Role owned by the signing-in provider, from the list of external roles the provider reported.
- **Reported set**: the value of `AuthProfile.externalRoles` for one sign-in. `undefined` means the provider reported nothing; an array, including an empty one, is a report.
- **Delta**: one membership addition or removal of one Role that the sync decides is needed.

## §4 Sign-in and sync flow

The sign-in callback (`federated-auth.ts`) exchanges the code and calls `fetchProfile` (`exchangeProviderProfile`, line 319), then resolves the profile through `terminal.resolve` (line 726) into one of three outcomes: a resolved user, a redirect error, or a registration grant for an unknown identity. For a resolved and active user (line 739) the sync runs immediately before the handoff code is issued (line 743). A person who has left the guild never reaches that point, so the rejection path carries its own, smaller sync (§7.4).

```mermaid
sequenceDiagram
  participant B as Browser
  participant C as Core callback
  participant P as plugin-discord
  participant D as Discord API
  participant S as External role sync
  participant M as Membership operation
  B->>C: callback (code, state)
  C->>P: fetchProfile(tokens)
  P->>D: current user, then member record in the guild
  alt member of the guild
    P-->>C: profile + externalRoles
    C->>C: terminal.resolve, then active check
    C->>S: reconcile(user, provider, externalRoles)
    loop one delta at a time, in the order of §7.2
      S->>M: one single-Role membership change
      M-->>S: applied, refused or failed
    end
    S-->>C: done (never blocks the sign-in)
    C->>B: handoff code
  else not a member, or still pending (notAMember: phase 2b, after OQ-13)
    P-->>C: rejection naming the Discord user
    opt that Discord user is already linked to an account
      C->>S: reconcile(user, provider, empty report)
      loop removals by Role id
        S->>M: one single-Role removal
      end
    end
    C->>B: generic login error
  end
```

The sync follows `terminal.resolve` because only then does a user exist, and it follows the active-status check because an inactive account must not receive memberships from a sign-in that is about to be refused. It precedes the handoff because a Role the person has lost should be gone from the authorization state before a session is minted; the reverse order would create a session whose first requests run with stale membership. The collaboration disconnect is a queued obligation, not part of the call: when an operation does not settle as succeeded (§7.3) the disconnect may complete after the session exists, once an administrator sweep finishes the operation. The order of the deltas is defined in §7.2. The result of the sync, including an exception inside it, never decides the handoff (§7.3); only the plugin's own gate can refuse a sign-in. In the rejection branch the sync runs before the error is returned because the refusal is the only moment Crowi learns that the person left; after it, there is no session to carry the news.

## §5 SDK contract

### §5.1 `AuthProfile.externalRoles`

`AuthProfile` (`packages/plugin-api/src/registries/auth.ts:9-28`) gains one optional field:

```ts
/**
 * The provider's own role/group IDs for this user, when the provider can report them.
 * `undefined`: this sign-in reported nothing; core changes no membership.
 * `[]`: the provider reported that the user holds none; core removes the user from every Role this provider owns.
 */
externalRoles?: readonly string[];
```

The two cases are different instructions and the distinction is a revocation-safety invariant. A plugin whose upstream call failed must reject the sign-in (`fetchProfile` already may); it must never return `[]` as a fallback, because that would revoke every synced membership of a person whose roles it simply could not read.

Bounds, enforced by core and not by the plugin: at most 250 entries (Discord's per-guild role limit), each 1 to 256 printable ASCII characters (the shape `RoleExternalKey.externalId` accepts, `EXTERNAL_ID` in `hono/handlers/admin/roles.ts`), duplicates collapsed. A report outside the bounds is a contract violation by the plugin: core applies no change, writes a warning log record and carries on with the sign-in (§7.3).

The provider namespace is not a field of the profile. Core takes it from the driver registration the callback is running for (`provider: name` in the `terminal.resolve` call), the same name it stores in `UserIdentity.provider`. A plugin therefore cannot report roles under another provider's namespace, because the namespace is never an input.

`extra` is left as it is. It is not persisted today, and this RFC does not make it a channel for roles.

### §5.2 Reporting that the person is not a member

This part is conditional: it is specified and built only if OQ-13 is confirmed (§15 phase 2b). Phases 1 and 2 do not depend on it.

`AuthVerifyResult`'s failure arm (`{ ok: false; reason: string }`, `auth.ts:34`) gains an optional member:

```ts
{ ok: false; reason: string; notAMember?: { providerUserId: string } }
```

A driver sets `notAMember` when the person authenticated successfully with the provider but does not belong to the group the plugin gates on, and gives the provider's stable user ID for them. It is the only way a rejection can carry a user identity, and it is only read from an `oauth2` driver's `fetchProfile`. An `oidc` driver rejects through `authorize`, whose failure result carries only a reason, so the guild-leave sync of §7.4 is not available to `oidc` drivers in this RFC; they still report `externalRoles` on sign-in. Core uses it for the guild-leave sync (§7.4) and otherwise treats the result as the ordinary `profile_rejected` failure: the browser sees the same fixed error and the plugin's `reason` is never logged. Every other failure (network error, malformed response) leaves `notAMember` unset, so it can never trigger a revocation.

### §5.3 Declaring role sync, and OIDC drivers

Reporting `externalRoles` is opt-in per driver. `OAuth2AuthDriver` and `OidcAuthDriver` gain `syncsExternalRoles?: true`, passed through by `createOAuth2Driver` and `createOidcDriver`. Core ignores `externalRoles` from a driver that does not declare it, and a provider only owns Roles while it is a registered driver that declares it (§8.1). A driver that declares it must have a name matching `/^[a-z0-9-]{1,50}$/`, checked when the driver registers, so that the audit marker built from it (§11) always fits the audit `detail` code format.

The `oauth2` branch of `exchangeProviderProfile` returns the plugin's profile as it is. The `oidc` branch builds the profile from hand-picked fields and forwards only `extra` (`federated-auth.ts:365-375`), so it would drop the new field. This RFC makes that branch forward `externalRoles` from the driver's `mapClaims` result, so the claim is generic across both driver kinds.

## §6 `@crowi/plugin-discord`

The plugin follows `packages/plugin-google/src/index.ts`: a zod (v3) `configSchema` with `.strict()`, secrets marked `@sensitive` so they are encrypted at rest when `CROWI_ENCRYPTION_KEY` is set, `configAtomicGroups` so the client ID and secret are stored as one document, `adminPlacement: { section: 'platform' }`, ja and en config labels, and a `registerAuth` call. Credentials are read lazily per request, and returning `null` hides the provider while it is unconfigured, so a config change applies without a restart. The per-request config hook (`getClientConfig`) reads `guildId` as well as the client credentials and returns `null` when any of the three is blank or `guildId` is not a snowflake, so a blank or malformed guild ID hides the provider instead of failing every member lookup.

Config fields:

| Field | Notes |
| --- | --- |
| `clientId` | Discord application client ID. |
| `clientSecret` | `@sensitive`. |
| `guildId` | The one guild whose members may sign in. Validated as a Discord snowflake (`/^[0-9]{17,20}$/`) by the `configSchema`. |
| `botToken` | Optional, `@sensitive`. A bot token of the same Discord application, with the bot added to the guild. Enables "sync now" (§7.8), role names in the admin UI (§10) and the bot lines of the setup check (§6.1). Without it, everything else works and sync happens only at sign-in. |
| `requiredRoleIds` | Optional list of Discord role IDs (snowflakes). When it is non-empty, only a guild member who holds at least one of them may sign in or sign up. When it is empty or absent, every guild member may. An entry that is not a snowflake fails the `configSchema`. |

The driver is `kind: 'oauth2'` with the fixed slug `discord` (stored as `UserIdentity.provider`), `syncsExternalRoles: true`, scopes `identify email guilds.members.read`, and PKCE if the authorization endpoint accepts it. It is built with `createOAuth2Driver` (`packages/plugin-api/src/registries/auth.ts:208`).

`fetchProfile(tokens)` makes two calls with the signing-in user's own access token:

1. `GET /users/@me` for the stable user snowflake (`providerUserId`), display name, avatar and the email with its `verified` flag.
2. `GET /users/@me/guilds/{guildId}/member` (scope `guilds.members.read`) for the member record.

It then decides:

- **Not in the guild**, or **a member with `pending: true`** (the server's membership screening is not finished, so the person is treated as not yet a member): reject with `notAMember: { providerUserId }`.
  Discord's reference for this call documents no error status or code for a person outside the guild. The plugin reports `notAMember` only on a response that has been confirmed, against the real API before phase 2 is specified, to mean "this user is not a member of this guild" and to differ from the response for a wrong or deleted guild (OQ-13). Until that is confirmed, the plugin never sets `notAMember`: a non-member is refused as an ordinary failure, and the guild-leave sync of §7.4 does not run.
- **Any other Discord failure** (network error, 5xx, rate limit, malformed body, any response not confirmed as a non-member): reject without `notAMember`. The sign-in fails and no membership changes; the plugin never substitutes an empty role list.
- **A member who holds none of `requiredRoleIds`** (only when that list is non-empty): reject without `notAMember`, as an ordinary failure, so the sign-in and a just-in-time sign-up are both refused. This check reads the same `roles` array as the report below, after the malformed-body check. Losing the required role is therefore handled like any other refused sign-in: the person keeps their Roles and sessions until the remedies of §13.1 apply, because this rejection does not run the guild-leave sync of §7.4.
- **Otherwise**: return `providerUserId` (the snowflake, never the username or discriminator, which rotate), `email` only when Discord reports `verified === true`, `name`, `imageUrl`, and `externalRoles` set to the member's role ID array.

The Crowi display name is Discord's `global_name`, falling back to `username`. No core code bounds a federated profile name today (registration stores the snapshot name as given, `services/auth-registration.ts:722`, and `User.name` has no length limit), and the name is text the person controls on Discord. The plugin therefore bounds it itself: it trims, removes control and bidirectional-override characters, and caps the result at 32 characters (Discord's own limit for both fields), falling back to `username` when nothing remains. A core-wide profile-name limit is out of scope.

RFC-0014 requires a provider-verified email for just-in-time account creation, and for a custom `oauth2` driver `fetchProfile` owns that decision. A Discord account with an unverified or missing email therefore cannot be created just in time, but may still sign in to an existing linked account.

A rejection reaches the browser only as the generic `profile_rejected` login error. The callback already collapses a rejected or thrown `fetchProfile` into that fixed code and logs a fixed debug string, never the plugin's reason (`federated-auth.ts:398-415`). The Discord access token never leaves `fetchProfile`; it is not stored and no refresh token is requested, so RFC-0014 §13's decision is unchanged.

Discord role IDs are numeric snowflakes. A `roles` array that is missing, is not an array, or contains any entry that is not a decimal string makes the whole body malformed: the plugin rejects the sign-in without `notAMember`. It never drops entries, because a shortened list would be read as a real report and would remove Roles.

### §6.1 Checking the setup

A Discord application is created by hand in Discord's developer portal; Discord has no manifest that creates one from a file, and the OAuth2 redirect URI is set only in the portal. A mistake in any of the pieces (client ID and secret, redirect URI, guild ID, required role IDs, mapped role IDs) shows up today only as the generic `profile_rejected` error when someone tries to sign in. The administrator therefore gets two checks.

1. **On save.** The plugin declares `verifyConfig` (the existing post-save probe, `packages/plugin-api/src/config-verification.ts`). It confirms that the client ID and secret are accepted by Discord's token endpoint, using the client-credentials grant, and reports the existing closed result (`ok`, or `failed` with `auth-failed` / `unreachable` / `unknown`). With a bot token it also confirms that Discord accepts the token, that the bot is in the guild, and that every role ID in `requiredRoleIds` and in the Discord mappings exists in the guild; a missing guild or role is `resource-missing`. Without a bot token it cannot check the redirect URI, the guild or the roles, because those need a signed-in Discord user.
2. **A test sign-in.** The Discord settings screen has a "test sign-in" action. The administrator signs in to Discord with their own account through the same authorization request as a real sign-in (so the redirect URI and scopes are exercised), and the callback, recognising a test request from its server-side state, runs `fetchProfile` and the checks below but resolves no user, issues no session, creates no account and runs no sync. It shows one line per check, each passed or failed with a fixed reason:
   - the redirect URI and the client credentials worked (the code was exchanged);
   - the guild ID names a guild the account is a member of, and the member is not `pending`;
   - with `requiredRoleIds` set, which of them the account holds, and so whether this account would be allowed in;
   - which mapped Crowi Roles this account would join or leave, by the computation of §7.1, without applying it.

   Each configured role ID that the account does not hold is shown as "not held". Without a bot token this is not an error, because the test cannot tell a mistyped ID from a role the administrator simply does not have; with a bot token, an ID that does not exist in the guild is shown as an error, with the role names from the guild. The result shows role IDs and the administrator's own labels only; it never shows the Discord token or the raw API response. The test request is bound to the administrator who started it, expires like a normal sign-in state, and cannot be completed into a session.

The test sign-in is a core feature of the federated sign-in (RFC-0014), available to every `oauth2` and `oidc` driver; Discord adds only the role lines. Its checks reuse the plugin's `fetchProfile`, so they cannot drift from what a real sign-in does.

## §7 External role sync

### §7.1 What the sync computes

For a user and a provider, with `reported` being `externalRoles` after bounds and deduplication:

1. If the provider is not a role-syncing provider, or `reported` is `undefined`, stop: no change.
2. Read all `RoleExternalKey` rows for the provider (the unique `(provider, externalId)` index serves a provider-prefix range) and group them by Role.
3. Keep only active Roles with explicit membership. The **owned** set is those Roles; the **desired** set is the owned Roles that have at least one mapping whose `externalId` is in `reported`.
4. Read the user's current role set. **Removals** are owned Roles the user holds that are not desired; **additions** are desired Roles the user does not hold. Roles the user holds that the provider does not own are never touched.
5. If both are empty, stop: no operation, no audit event.
6. Otherwise apply each delta (§7.2).

### §7.2 How deltas are applied

The sync adds no new membership operation. It drives the existing single-Role membership change (`runMembershipChange`, `packages/api/src/service/page-access/admin-operations.ts:1526`) once per delta, in this order, each group ordered by Role ID: the additions that fit under the 64-Role cap, then the removals, then the additions that fit in the room the removals freed. Additions come first so that a Discord role swap works: when Discord role X maps to Role A and Y to Role B, both carrying MANAGE on one policy, and the person is the only actionable manager, adding B before removing A lets the manager-loss check (`assessManagerLoss`) see B as a remaining holder, so A is removed without a confirmation. Each removal runs as its own operation, so two Roles that together hold the only actionable MANAGE cannot both be removed by one sign-in: the second removal is assessed against the state the first one left. That runner takes an `AdminOperationContext` of `{ dispatcher, actorId, idempotencyKey }` (`admin-operations.ts:1352-1356`) and does not itself require a web-session administrator, so core can call it with:

- `actorId` set to the signing-in user (the person whose own sign-in caused the change, which is truthful and needs no sentinel actor);
- the admin dispatcher (`createAdminAuthorizationDispatcher(crowi)`, `admin-operations.ts:1326`), the same one the administrator routes use, so the audit, invalidation and disconnect ports are registered;
- a deterministic idempotency key derived from an event that happens once, the Role and the action: the OAuth state value of this callback for a sign-in, the pending-registration row for §7.5, and the removed `UserIdentity._id` for an unlink (§7.7), which is fresh for every link. Operations are unique on `(actorKey, command, idempotencyKey)` (`models/authorization-operation.ts:93`) and a repeated key replays the stored result, so a key built only from user, provider, Role and action would make a later sign-in or unlink replay an earlier success and skip a removal;
- a marker naming the provider on whose behalf it writes, which is what lets it pass the owned-Role guard (§8.2). The marker is part of the stored, server-built operation intent, carried as the audit descriptor's `detail` code `external-sync-<provider>` (§11), so the guard reads it from the intent both when the operation starts and when it is resumed (`executeMembership` re-runs `membershipPreflight` from the stored intent). No request contract accepts it from a client, and the access-change plan path, which builds its own intent, never sets it.

Consequences, stated plainly:

- **One generation advance and one collaboration disconnect per changed Role.** A sign-in that changes three Roles advances the user's authorization generation three times.
- **The set is applied non-atomically.** The sequence is not a transaction; a crash or refusal midway leaves a partial result, and the next Discord sign-in converges because the sync is a pure function of the reported set and stored state.
- **An addition refused by the 64-Role limit is skipped, and a removal refused by last-manager protection is skipped.** The sync passes no destructive confirmation, so a removal that would leave a policy without an actionable manager comes back as `destructive-confirmation-required` and is not applied; the remaining deltas still run. The administrator's confirm-destructive route cannot finish such a removal: the owned-Role guard (§8.2) sits in `membershipPreflight`, which runs before the manager-loss assessment and the confirmation digest, so every manual change to an owned Role is refused first. The remedies are to give the policy another manager so the next sign-in can remove the Role, or to deactivate the user. A refusal is reported by the structured warning of §7.3 (code `removal-refused-last-manager`), which the operator documentation tells administrators to watch for; no other signal exists.
- **A concurrent change to the same user** (a second sign-in in another tab, an administrator action) can make a delta fail on a stale generation. When the other writer moved the generation by exactly one, the delta is refused as stale, skipped, and the next sign-in converges. When it moved by more (two syncs of one user interleaving), the operation is left recovery-required. It then appears in the existing recovery inventory, and the administrator's recovery repair settles it. The sync logs the operation ID. It needs two concurrent sign-ins of one person, an administrator can recover it with the existing tools, and no runtime serialization is added for it.
- **Additions that cannot fit are not started.** Before starting the remaining additions, the sync compares them with the room left under the 64-Role limit after the removals, and skips the ones that do not fit without starting an operation (each is logged). Removals are bounded by the at most 64 Roles the user holds, so one sign-in starts at most 128 operations (64 removals, then at most 64 additions). A persistent condition, such as a desired set larger than the room, therefore creates no operation rows on each sign-in.
- **A conflicted Role** (§8.2) is skipped by every provider's sync and logged.

### §7.3 Failure policy

A sync that cannot complete never blocks a sign-in that the plugin gate accepted. The whole sync call is wrapped: the service catches every exception, including those of `readUserAuthorizationState`, the mapping read and `assessManagerLoss` (which rethrows anything that is not a snapshot-integrity error), writes one warning record and returns, so the callback never reaches Hono's 500 handler between `terminal.resolve` and the handoff issue. The inline work is bounded: a sync stops starting new deltas after a fixed deadline (10 seconds) and logs the deltas it did not start; one sign-in starts at most 128 operations (§7.2), and the next sign-in converges on the rest.

Outcomes are handled as follows. An operation that settles as succeeded, or as `pending`, counts as applied: `pending` is returned only after the compare-and-set on `UserAuthorizationState.roleIds` was accepted and the audit obligation ran, with the invalidation and disconnect obligation still outstanding, so the membership has changed and the audit row exists. A refused delta, or a report outside the bounds, leaves the user's roles as they were for that delta; the session is issued; one structured warning record (RFC-0025) names the user, the Role, the provider and a reason code. A `pending` delta is also logged as a warning with the operation ID, because its collaboration disconnect has not been accepted yet. Any other outcome (`internal-error`, a recovery-required operation) is logged as a warning with the operation ID and is not counted as applied. Such an operation may or may not have passed the compare-and-set, and its audit row and its invalidation and disconnect obligations may not have run (the audit is written inside the operation's finish step). Crowi has no background sweeper: authorization operations are resumed only by the administrator sweep on the access screen (`hono/handlers/admin/access.ts`, `runAdminAuthorizationSweep`) and by cutover maintenance. The operator documentation names the warning codes, and running the sweep is the remedy. The sync itself never retries an operation. A later sign-in recomputes the deltas from the stored role set: a delta whose compare-and-set was accepted is no longer a difference, and one that was not is started again under a fresh key. The record never contains the plugin's reason string, a Discord token or the reported role list. Skipped deltas are not audit rows: no mechanism records refused operations, and none is added (§11).

The reason is administrative recovery: blocking sign-in on a membership problem would lock out exactly the people an administrator may need in order to fix it.

### §7.4 A person who left the guild

This part is conditional: it is specified and built only if OQ-13 is confirmed (§15 phase 2b). Phases 1 and 2 do not depend on it.

When `fetchProfile` rejects with `notAMember` (§5.2), core looks up `UserIdentity` for `(provider, providerUserId)`. If the identity is linked to an account, core runs the sync for that user with an empty reported set, which removes every Role the provider owns for them, and then refuses the sign-in with the generic error. If the identity is not linked, it only refuses. Any linked account is covered, active or not, because the effect is a removal. The trigger is a successful authentication as that Discord user followed by Discord's own statement that they are not in the guild, so it cannot be provoked by a third party.

The trigger relies on the plugin separating a non-member from every other failure (§6, OQ-13): a wrong or changed `guildId` must reject as an ordinary failure, never as `notAMember`. Until OQ-13 confirms that Discord's responses allow this, the plugin never sets `notAMember` and this section does not run; the core seam of phase 1 is built and tested with a fake driver and does not depend on it. If the guild is changed anyway, every mapping is inert for the new guild and §13.3 applies.

This is the only way to act on a departure without a bot: the person has no valid sign-in left, so a failed attempt is the one event Crowi sees. It needs the person to try; a person who leaves and never returns keeps their Roles (§13.1). If the departed person held the only actionable MANAGE path of a policy, the removal is refused by last-manager protection (§7.2), the person cannot sign in again so it is never retried, and their sliding session keeps the Role. The refusal is visible only as the warning of §7.3; the remedy is deactivating the user (§8.4).

### §7.5 New accounts: the registration screen path

When `terminal.resolve` answers `registration`, no User exists yet and the person completes a registration screen first (`services/auth-registration.ts:189` builds the grant, `provisionPendingRegistration` completes it). The reported set rides on the pending-registration profile snapshot (`PendingAuthRegistrationProfileSnapshot`, `packages/api/src/models/pending-auth-registration.ts:89`), under the bounds of §5.1, and is never re-fetched from Discord. When registration completes in the `active` outcome (`hono/handlers/federated-registration.ts:106`, before the handoff code is issued), the sync runs with the stored report. A registration that ends in `approval_required` applies nothing; the person's roles are set at their first Discord sign-in after approval.

The snapshot normally keeps the profile of the first callback. The reissue branches that preserve an existing row and that revive a cancelled one (`pending-auth-registration.ts` around lines 176-181 and 335-395) therefore refresh `profile.externalRoles` from the new callback, which carries a current report; the other snapshot fields keep their stored values. A provisioning row has no expiry and an active row lives 24 hours, so the stored report can be as old as the row: up to 24 hours for an active row and with no fixed limit for a provisioning row. The report applied at completion is the one from the last callback that issued or refreshed the grant, and the next Discord sign-in corrects any difference.

### §7.6 What does not sync

- The link flow (`link-start`, link completion) attaches an identity to the signed-in user and never syncs. A user who links Discord and never signs in with it gets no roles until they do.
- Non-Discord sign-ins never sync a Discord-owned Role, because the provider namespace is the signing-in driver's name.
- A provider that does not declare role sync (Google, GitHub, today's OIDC drivers) never triggers a sync.

### §7.7 Unlinking an identity

A person who still holds an owned Role after losing their linked identity could never be reached by a later sign-in, and administrators cannot edit the Role (§8.2). Two paths remove a `UserIdentity`: the self-service unlink (`unlinkFederatedIdentity`, `auth/auth-provider-linking.ts:247`, called from `hono/handlers/federated-auth.ts`) and the administrator unlink (`hono/handlers/admin/users.ts`, audit kind `user.identity-unlink`). Both call `removeIdentityAndJournal` (`auth-provider-linking.ts:187`). The decision is made at that shared seam: after the identity is removed and journaled, `removeIdentityAndJournal` runs the sync for that user and that provider with an empty report, if the provider is role-syncing. The actor is the person who performed the unlink (the user themselves, or the administrator), with the same `external-sync-<provider>` marker. The idempotency key includes the removed `UserIdentity._id` (§7.2), so a second link and unlink of the same person never replays the first unlink's result. The failure policy of §7.3 applies: an exception or a refused removal is logged and does not undo or fail the unlink, and a refused removal (last manager) leaves the §7.2 remedies as the exit.

### §7.8 Sync now

When the plugin has a bot token (`botToken`, §6), the Discord settings screen offers "sync now". It reconciles every user linked to a Discord identity in one administrator request, so a role taken away or a person who left the guild is applied without waiting for that person's next sign-in.

For each `UserIdentity` whose provider is `discord`, in `_id` order, the plugin calls `GET /guilds/{guildId}/members/{providerUserId}` with the bot token and core runs the sync of §7.1 for that user:

- **A member record**: the report is the member's `roles`. When `requiredRoleIds` is non-empty and the member holds none of them, the report is empty instead, so the person loses every Role Discord owns for them, the same as a person who left.
- **Discord's "unknown member" error** for a guild the bot can read: the report is empty. The bot route returns distinct error codes for an unknown member and an unknown guild, so a wrong guild ID can never be read as everyone having left; OQ-13 confirms the codes before the plugin is specified.
- **Anything else** (unknown guild, missing access, rate limit beyond the retry the plugin makes on Discord's `retry_after`, network error, malformed body): no report for that user and no change; the user is counted as failed.

The actor is the administrator who pressed the button, with the `external-sync-discord` marker (§7.2). The idempotency key is built from a run ID minted when the button is pressed, the user, the Role and the action, so pressing it again starts fresh operations that converge on the same state. Deltas, ordering, limits and the failure policy are those of §7.2 and §7.3.

The run is inline and bounded. It stops starting new users after a fixed deadline (60 seconds) and reports how many users it did not reach; pressing the button again continues, because a reconciled user produces no deltas. A deployment of a few hundred people fits in one run. There is no scheduler and no cross-replica coordination: two administrators pressing it at once is the concurrent-change case of §7.2.

The result screen shows counts (reconciled, changed, unchanged, failed, not reached) and lists, by Crowi user, who left the guild or no longer holds a required role. "Sync now" removes Roles but does not deactivate anyone or end sessions: such a person can still see Pages open to everyone until the administrator deactivates them, which the list links to.

`GET /guilds/{guildId}/members/{userId}` is expected to need only that the bot is in the guild, not the privileged Server Members intent; OQ-13 confirms this. If it needs the intent, the operator documentation says to turn it on in the developer portal and the setup check (§6.1) reports it.

## §8 Role-level ownership

### §8.1 When a Role is owned

A Role is owned only through a mapping whose provider is currently a registered auth driver that declares role sync (§5.3). Provider match is exact: the mapping's `provider` equals the driver name. Mapping rows for any other provider string, which the admin routes accept today (`hono/handlers/admin/roles.ts:60-69`), stay inert: they give no ownership, trigger no sync, and the admin UI marks them. Nothing is migrated or deleted. Ownership is derived from the existence of mapping rows and the driver registry at the time of each check, so there is no second record that could disagree with membership. If a role-syncing plugin is removed from the runner, its Roles stop being owned and become ordinary Roles. Conversely, mapping rows that already exist for a provider name when its plugin is installed start owning their Roles at that moment, without the confirmation of §8.3; the administrator who installs the plugin reviews the existing rows first, and the next Discord sign-in reconciles each member.

### §8.2 What ownership means

For an owned Role:

- **Only the sync changes membership.** The administrator add and remove routes, and the access-change plan path that executes `membership.add` / `membership.remove` (`packages/api/src/service/page-access/access-change-execution.ts:560`), refuse a change to an owned Role with an error that names the managing provider. The guard sits in the shared membership preflight (`membershipPreflight`, `admin-operations.ts:1074`, which already refuses `implicit-all` Roles with `role-implicit`), and an approved access-change plan executes as the same `membership-change` operation (`admin-operations.ts:445` reads the plan context off that operation's intent), so the preflight also runs when a plan proposed with a personal access token is executed after the Role became owned. Phase 1 confirms with a test that no other membership writer bypasses the preflight. The sync path bypasses the guard explicitly, and only for the single provider that owns the Role (never for a conflicted Role).
- **A Role has at most one syncing provider.** The mapping write path refuses a mapping for a Role already owned by a different role-syncing provider. That check runs only when a mapping is written, but ownership is derived from the driver registry at each check, so installing a second role-syncing driver whose pre-existing rows already name an owned Role can produce two owners. Such a Role is conflicted: every sync skips it and logs, and the guard refuses all membership writes to it, the sync's own included, until an administrator removes the mappings of one provider.
- **`implicit-all` Roles cannot be mapped by a role-syncing provider.** Membership of `everyone` is not an explicit relation.
- **Mixing manual and synced members means two Roles.** The administrator creates a Role for synced members and another for hand-picked ones and binds both in the policies where they should apply.
- **A user without a linked identity for the provider cannot join.** Only the sync adds members, and it runs only for a user who signed in through that provider.

### §8.3 Mapping a Role that already has members

Setting the first mapping of a role-syncing provider on any Role requires an explicit confirmation. The confirmation shows the current member count and whether the Role is bound with MANAGE in any policy at that moment, and says that existing members are reconciled by their next Discord sign-in: those who hold the mapped Discord role keep the membership, those who do not lose it, and a member who never signs in with Discord keeps it until the mapping is removed. It also names the consequence for a Role that carries, or may later carry, MANAGE in some policy: the guild's role holders then decide who holds that Role, so the Discord server's administrators control who administers it. This is allowed because binding-level permission means the Role confers only what local policy grants it (§12).

The confirmation is a request field of the mapping write that carries the member count and the MANAGE flag that were shown; the write compares them with the live values and resolves as stale when either differs, like the confirmation digests elsewhere in this subsystem. It is part of the write's request fingerprint, so a resend of the same unconfirmed request cannot be replayed as a confirmed one. Binding an already-owned Role to MANAGE later goes through the root-policy edit path, whose confirmations cover only destructive lowering; this RFC adds no warning there, and the admin UI shows the owned-Role indication in the policy binding picker instead (§10).

### §8.4 Lifecycle

- **Editing a label** is its own write that changes only the label of an existing mapping. It neither releases nor re-owns the Role and needs no confirmation. An unset followed by a set would release the Role in between and make the set a first mapping that asks for the §8.3 confirmation, and setting an identical pair resolves as stale without updating (`models/role-external-key-write-state.ts:222`, `:243`), so phase 1 adds this label write next to set and unset. The label is part of its request fingerprint.
- **Unmapping.** Removing the last mapping of the syncing provider releases the Role (also the way out of a conflicted Role, once one provider's mappings are gone). Its current members are left as they are and become ordinary explicit members that an administrator can manage by hand.
- **Evicting a member of an owned Role.** An administrator cannot remove one person from an owned Role and have it last while that person still holds the mapped Discord role: unmapping, removing the member and mapping again works only until the person's next Discord sign-in, which adds them back. The durable ways are to take the Discord role away in Discord (effective at their next Discord sign-in) or to deactivate the user in Crowi (effective at once, and ends their sessions). This is the cost of Role-level ownership (§14.1); operator documentation states it.
- **Deleting an owned Role.** Role deletion is a deactivation that is refused while the Role has members or while any current policy binds it (`preflightRoleDeactivation`, `models/role.ts:340-367`). Deletion already removes the Role's mappings (`cleanupRoleExternalKeys`, `models/role-external-key.ts:110`). The procedure is: unmap (only so that the members can be removed by hand), remove the members, remove the Role from every policy binding, delete.

## §9 Data model

No new collection is introduced. The changes are one mapping attribute and one snapshot field, shown below. Ownership has no field of its own.

```mermaid
erDiagram
  ROLE_EXTERNAL_KEY {
    string provider "existing; matched exactly against the driver name"
    string externalId "existing; the Discord role ID"
    ObjectId roleId FK "existing"
    string label "added; optional display label, never used for matching"
  }
  ROLE {
    ObjectId _id PK "existing"
    string membership "existing; implicit-all roles cannot be mapped"
  }
  USER_AUTHORIZATION_STATE {
    ObjectId userId PK "existing"
    ObjectId[] roleIds "existing; source of truth, CAS-written one Role per delta"
    number generation "existing; advanced by each applied delta"
  }
  PENDING_AUTH_REGISTRATION {
    string provider "existing"
    string providerUserId "existing"
    string[] profile_externalRoles "added; bounded, refreshed on reissue"
  }
  ROLE ||--o{ ROLE_EXTERNAL_KEY : "owned when a row names a role-syncing provider"
  ROLE }o--o{ USER_AUTHORIZATION_STATE : "via roleIds, derived as RoleMembership"
```

Mappings are many-to-one: several Discord role IDs may map to the same Crowi Role (the user holds the Role when they hold any of them), and one Discord role ID maps to one Role because `(provider, externalId)` is unique. The label is display-only; the ID is the identity. This follows the relation-shaped persistence preference of RFC-0026 §5: rows with a unique index, no `$`-operator arrays. The mapping read by provider uses the existing unique index as a prefix range.

The pending-registration addition stores at most 250 strings of at most 256 characters, so a snapshot stays under 64 KiB in the worst case and is a few kilobytes in practice (Discord role IDs are at most 20 digits).

## §10 Admin UI

- **Plugin settings** (`/admin/plugins`): guild ID, client ID and client secret, using the existing plugin settings screen, with ja and en labels.
- **Role mapping editor.** No mapping editor exists in `packages/web` today; this RFC adds one. It sits on the Role page of the admin access screen, on top of the existing set, unset and list mapping contracts (`packages/api-contract/src/contracts/admin/roles.ts`): add or remove a Discord role ID with an optional local label, and edit a label in place (§8.4). The set contract gains the optional `label` field and the confirmation (§8.3), both part of the request fingerprint; that contract change and its regenerated OpenAPI artifacts land in phase 1 with the write rules, because the pre-push `pnpm check:openapi` gate fires there.
- **Owned Role indication.** A Role read tells the UI whether the Role is owned (or conflicted) and by which provider, so the member add and remove controls are disabled with the reason instead of failing after submit, and the policy binding picker marks the Role. Mapping rows for a provider that is not a role-syncing driver are marked as inactive.
- **Audit labels.** The audit screen shows the `external-sync-<provider>` marker on membership events, ja and en.

- **Sync now** (§7.8): the button, shown only when a bot token is set, and its result screen.

With a bot token, the mapping editor and the `requiredRoleIds` field pick roles by name from `GET /guilds/{guildId}/roles`, and stored IDs are shown with their current Discord names; an ID no longer in the guild is marked. Without one, the administrator enters role IDs, found with Discord's developer mode, and a local label.

## §11 Audit and logging

Each delta is its own operation, so the existing audit identity holds: one `AuthorizationAuditEvent` per operation, keyed by a unique `operationId` (`models/authorization-audit-event.ts:92`, `:105`). Kinds stay `membership.add` and `membership.remove`, with the existing `{ roleId, userId }` target. A sync change is marked by the descriptor `detail` code `external-sync-<provider>`, where `<provider>` is the driver name; the code fits the existing `detail` format (`/^[a-z0-9-]{1,64}$/`, `DETAIL_CODE` in `admin-operations.ts`) because role-syncing driver names are constrained to 50 characters of that alphabet (§5.3). `actorId` is the signing-in user. No audit kind, target key or required field changes, and `validateAdminAuditDescriptor` keeps accepting only `succeeded` outcomes (`admin-operations.ts:186`).

The audit therefore records only applied changes (succeeded or `pending`, §7.3), one per actual change, and none for a sign-in that changes nothing. Refused and failed deltas are structured log records (§7.3), not audit rows. `detail` never contains a Discord token, the list of external roles, or the plugin's rejection reason.

## §12 Security analysis

**Trust boundary.** A plugin supplies a list of opaque strings and, on rejection, one provider-side user ID. Core decides the provider namespace, validates bounds, reads the mappings, and performs the write. A plugin cannot name a Role and cannot assert roles under another provider's name. The deny list on `ctx.model()` is misuse prevention for plugin authors, not isolation from code that runs in the same process (`plugin-context.ts:134-147`); this RFC promises no more than that. Mapping creation stays an administrator web-session action (`createJwtAdminRequired`); personal access tokens and OAuth tokens cannot create mappings.

**`RoleExternalKey` becomes an authorization model.** `AUTHORIZATION_MODEL_NAMES` omits `RoleExternalKey` on purpose because a mapping used to confer no access (`authorization-models.ts:9`, and `plugin-context.test.ts` asserts it is grantable through `modelAccess`). Once a mapping grants membership, a plugin able to write mappings could grant membership to anyone who signs in with a driver of its choosing, which is an authorization bypass. The model therefore joins `AUTHORIZATION_MODEL_NAMES`, which feeds only the plugin-facing deny list in `ctx.model()` (`plugin-context.ts:141-147`); the explanatory comment changes and `plugin-context.test.ts` now asserts denial. The first-party source gate (`authorizationModelNames` in `models/authorization-model-boundary.test.ts`) is a separate list of private, unregistered models and does not change: `RoleExternalKey` stays registered and core code keeps reading it with the one-argument `crowi.model('RoleExternalKey')`.

**Revocation safety.** `undefined` changes nothing and `[]` removes only that provider's owned memberships. A failed or malformed Discord call rejects the sign-in without `notAMember`, and only a response confirmed to mean "not a member of this guild" sets `notAMember` (§6, OQ-13), so an upstream failure or a wrong, changed or deleted guild is not read as a departure. The one case that still revokes is an administrator changing `guildId` to a valid but different guild: that is a configuration change and §13.3 states its effect. A report outside the bounds changes nothing. A plugin that lies in `notAMember.providerUserId` can at most remove synced memberships of an account linked to its own provider, which a plugin that can already return any profile could do anyway.

**Account takeover.** No email auto-link (RFC-0014 §11, A-2): a Discord sign-in whose email matches an existing account is told to sign in and link. Identity is the Discord snowflake through the unique `(provider, providerUserId)` index; usernames and discriminators are never used. Only an email Discord reports as verified is set on the profile, so an unverified Discord email can neither create nor match an account. A sync applies only to the user `terminal.resolve` returned (or the linked user a `notAMember` lookup found), so a Discord account cannot cause roles to be applied to a different Crowi account.

**Privilege.** A synced Role confers no permission by itself. Page access is decided by policy bindings, and RFC-0026 §19 OQ-1 keeps authority local. A Discord role holder gains nothing that local policy has not already granted to the mapped Role. The one amplifier is a mapped Role that carries MANAGE in some policy: control of that Discord role is then control of that authority. This is allowed and called out in the confirmation of the first mapping of any Role (§8.3, which shows whether the Role carries MANAGE then); a later MANAGE binding of an owned Role is shown only by the owned-Role indication in the policy picker (§10). Refusing it would make a Discord server owner's trust relationship impossible to express.

**Revocation strength and its limit.** A sync removal uses the same generation advance and the same disconnect obligation as an administrator removal (RFC-0026 §9, §12). An operation that does not settle as succeeded is finished only by the administrator sweep (§7.3); where an administrator sees a 202, the sync leaves a warning log record. What it cannot do is notice a Discord-side change between Discord sign-ins (§13.1).

**Last-manager protection and caps.** Removals honour the manager-loss assessment; additions honour the 64-Roles-per-user limit; the 1024-active-Roles cap is unaffected because the sync creates no Roles. Refused deltas are skipped and logged, and none blocks sign-in.

**Secrets.** The client secret is `@sensitive` and encrypted at rest when `CROWI_ENCRYPTION_KEY` is set. No Discord access or refresh token is persisted. No new environment variable is added.

**Logging.** Failures log fixed strings and identifiers; the plugin's reason string, tokens and role lists are never logged or put into `detail`.

## §13 Operations

### §13.1 Staleness

Roles are as fresh as the person's last sync trigger (§0), in practice their last Discord sign-in, and that window is not bounded by session length. Refreshing an access token issues a new 30-day refresh token (`refreshAccessToken`, `packages/api/src/util/jwt.ts:188-211`), so a person who keeps using Crowi never has to sign in again. A person who leaves the guild, loses a Discord role or is banned therefore keeps their Roles for as long as their session keeps sliding, and for as long as they sign in by any method other than Discord. Only the triggers of §0 apply the gate or the sync.

The administrator's immediate remedies are:

- **Press "sync now"** (§7.8, with a bot token), which removes the Roles of everyone who left or lost a mapped or required Discord role. It does not end sessions, so a person who left can still see Pages open to everyone until deactivated.
- **Deactivate the user** (existing user administration), which ends their sessions.
- **Remove the mapping**, which releases the Role so the administrator can remove members by hand (§8.4). This lasts only for people who no longer hold the mapped Discord role; for one who still holds it, the durable remedy is deactivation or taking the role away in Discord (§8.4).

Operator documentation states the window, these remedies, the warning log codes of §7.3 to watch, and running the administrator sweep when one of them reports an unfinished operation.

### §13.2 Unlinking and refused removals

Unlinking Discord runs an empty-report sync (§7.7) and revokes every owned Role the person can lose. A removal refused by last-manager protection leaves the Role in place; only the warning log shows it, and the remedy is giving the policy another manager before the next sync, or deactivation.

### §13.3 Changing the guild ID

Mappings hold Discord role IDs, which belong to one guild. After `guildId` is changed, every existing mapping is inert for the new guild: the next Discord sign-in of each linked member finds none of the mapped role IDs and strips the owned Roles. Operator documentation says to unmap the old IDs and map the new ones before or immediately after the change, and that the change is a maintenance operation.

### §13.4 Deploying

The change adds ownership checks to the membership write path and a new optional field on a collection. Deploy it the way other core authorization changes are deployed: stop the api replicas, deploy, start them again. The window this leaves is an operator who skips that and runs mixed builds, where an older replica would not apply the owned-Role guard and an administrator could hand-edit an owned Role; the next Discord sign-in reconciles it, and restarting every replica on one build closes the window. No runtime mechanism is built for that case.

### §13.5 Release line

The implementation lands on its own line, `dev-2.2`, cut from `dev-2.1` (§16 OQ-9). Nothing in the design depends on code that exists only on a non-main line; RBAC and the auth-plugin runtime are both already on main, and 2.0 is feature-frozen, so the work does not land on main before 2.0 ships.

## §14 Alternatives considered

### §14.1 Per-membership origin marker

Roles could mix manual and synced members if core recorded a third relation `(userId, roleId, provider)` meaning "this membership was created by sync", with the sync touching only rows it owns, manual membership winning when both exist, and an administrator removal either lasting until the next sign-in or stored as a suppression record. This is the most flexible semantics. It is rejected because `UserAuthorizationState.roleIds` is the source of truth and `RoleMembership` is derived from it, so a marker would be a third record that every membership writer (the admin operation, the plan executor, the reconcile, recovery repair in `recovery-inventory.ts` and `recovery-repair.ts`) has to keep consistent. A drift between the marker and the real membership is a data-integrity defect, there are four combined states (synced, manual, both, suppressed), and more operations and tests follow. Role-level ownership gives most of the value for a small fraction of the states.

### §14.2 A Discord-only plugin with private tables

The plugin would keep its own mapping and membership tables and push changes itself. Rejected: a plugin cannot write membership, so the origin information would still have to reach core, and a second provider would have nothing reusable.

### §14.3 A bot with periodic reconcile or gateway events

A persistent gateway connection receiving member events, or a periodic job polling the linked users, would apply Discord-side changes without an administrator. Rejected: a gateway connection or scheduler must run on exactly one replica (an operating procedure for multi-replica deployments), and gateway member events need the privileged Server Members intent. Discord's HTTP webhook events carry no member or role events, so they are no substitute. The optional bot token is accepted only for the administrator-triggered "sync now" (§7.8), role names and the setup check, which need none of that.

### §14.4 Stateless claim re-evaluation

Evaluating the reported roles on each request, without storing membership, avoids cleanup. Rejected: per-page grants, the membership list shown to administrators, Role member counts and the audit trail all need a stored membership, and RFC-0026's revocation model is built on stored memberships and an authorization generation.

### §14.5 Push provisioning

A push-style provisioning protocol where the identity provider calls Crowi has no Discord equivalent.

### §14.6 Storing the user's refresh token for periodic sync

Crowi could keep an encrypted Discord refresh token per identity and resync in the background. Rejected: it reverses RFC-0014's decision that sign-in never requests offline access (§7, §13), introduces a long-lived credential for every user, and Discord's rotating single-use refresh tokens add failure modes.

### §14.7 A Discord-only core path

Keeping the seam out of core's SDK and special-casing Discord in the callback saves one optional field and one service but gives a later provider nothing to build on. The cost of the generic form is one optional field, one declaration flag and one provider-agnostic service.

### §14.8 A new multi-Role operation and new audit kinds

A single operation that applies a user's whole delta at once, with `membership.sync-add` and `membership.sync-remove` audit kinds, would give one generation advance per sign-in and a distinct trail. Rejected: the role-set compare-and-set has only an add-only shape and a single-Role removal shape with a per-Role manager-loss assessment, so an atomic multi-Role removal would need a new compare-and-set and a joint manager-loss assessment; the audit identity is one row per operation. Driving the existing operation per delta reuses all of that, makes the manager-loss check see earlier removals, and costs only repeated generation advances and a non-atomic application that the next sign-in repairs.

### §14.9 A system actor for sync audit events

A dedicated actor identity would make the trail read as "the system did this". Rejected: the signing-in user's own action caused the change, `actorId` is a required ObjectId on the audit row, and a sentinel value would change that contract. The `detail` marker distinguishes sync changes.

## §15 Phased implementation plan

Each phase becomes a spec under an umbrella spec.

1. **Core seam.** `AuthProfile.externalRoles` and its bounds; the `syncsExternalRoles` declaration and the driver-name check; `externalRoles` forwarding in the `oidc` branch; the external role sync service with the admin dispatcher, its idempotency keys, and its marker in the stored operation intent; the owned-Role guard in the membership preflight; the mapping write rules (one owner, conflicted Roles, no `implicit-all`, label write, digest-bound confirmation) with their `packages/api-contract` change and regenerated OpenAPI artifacts (`pnpm check:openapi`); `RoleExternalKey` added to the plugin deny list `AUTHORIZATION_MODEL_NAMES` only, with its comment and `plugin-context.test.ts` (the source-gate list is unchanged); the empty-report sync in `removeIdentityAndJournal`; the exception wrapper and deadline of the sync; the call in the sign-in callback (resolved branch); the pending-registration snapshot field, its refresh on reissue, and the call at registration completion. Tests: undefined versus empty, add, remove, no-op, the role swap with one actionable manager, a `pending` operation logged with its ID and counted as applied, an operation that is neither succeeded nor pending logged with its ID and not counted as applied, the marker surviving a resumed operation, a second unlink after relinking still removing the Role, additions that do not fit started as no operation, an exception inside the sync not blocking sign-in, both unlink paths, a conflicted Role, 64-Role limit, last manager, stale generation, out-of-bounds report, the guard on both write paths, the resolved, registration and link branches, a plugin unable to name another provider.
2. **`@crowi/plugin-discord`.** The package, its config (including the optional `botToken`), driver and `fetchProfile`, registered in the reference runner. The plugin refuses a non-member as an ordinary failure and never sets `notAMember`. Tests with a fake `fetch`: member, non-member and wrong guild (both an ordinary refusal), invalid or blank `guildId`, long and control-character display names, pending member, unverified email, Discord 5xx and rate limit, malformed body including a non-decimal role entry, oversize role list, `requiredRoleIds` empty versus set and held versus not held (a refusal for a missing required role never sets `notAMember`), and the `verifyConfig` save check answering `ok` and `auth-failed`. Real Discord is never called in tests.
2b. **Guild-leave revocation (only if OQ-13 is confirmed).** `notAMember` on the rejection result (§5.2), the plugin setting it on the confirmed non-member response, and the empty-report sync in the rejection branch of the callback (§7.4). Tests: the rejection branch for a linked and an unlinked identity, a wrong guild never setting `notAMember`. If OQ-13 cannot tell a non-member from a wrong guild, this phase is not specified and nothing in phases 1 and 2 depends on it.
3. **Admin UI.** "Sync now" (§7.8): the admin route that walks linked identities, the bot member lookup in the plugin, the run ID and deadline, and the result screen, with tests for a changed, an unchanged, a departed, a required-role-less and a failed user, an unknown guild changing nothing, and a second press converging; role names from the bot in the mapping editor and the `requiredRoleIds` field; the mapping editor on the phase 1 contract, owned-Role indication, inert-row marking and plugin settings, and the test sign-in of §6.1: its core request and callback mode for every `oauth2` and `oidc` driver (bound to the starting administrator, never resolving a user, issuing a session, creating an account or running a sync), the Discord role lines, and the result screen. Tests: a test callback leaves no user, identity, session, pending registration or operation row; another person cannot complete an administrator's test request; the shown Role changes equal what §7.1 would compute.
4. **Docs and release.** ja and en operator documentation (Discord application setup, the mapping and ownership rules, the staleness window, the administrator's remedies, the guild-ID change and the warning log codes) under `apps/crowi-site/content/docs`, the plugin API page, the account-security page, and a `minor` changeset.

Observable acceptance, applied across the phases:

- A guild member signs in and, if the registration mode allows, gets an account with a verified email; a non-member or pending member is refused with the generic login error and no account or identity is created.
- An existing account with the same email is never linked automatically.
- After a Discord sign-in the user belongs to exactly the mapped Roles whose Discord role they hold; losing a Discord role removes the Role at the next Discord sign-in with the generation advance and collaboration disconnect.
- Once OQ-13 is confirmed, a linked user who tried to sign in after leaving the guild loses every Role Discord owns for them (unless last-manager protection refuses a removal, which is logged) and is refused. Unlinking Discord does the same, independently of OQ-13.
- A report with `externalRoles` undefined changes nothing; `[]` removes only owned memberships; a failed Discord call rejects the sign-in and changes nothing.
- Membership of an owned Role cannot be changed by an administrator or by an access-change plan; the error names the provider.
- One audit event per change whose operation succeeded or is `pending` (§7.3), marked `external-sync-discord`; skipped or unfinished changes are warning log records and the user still signs in.
- With `requiredRoleIds` set, a guild member who holds none of them is refused at sign-in and at sign-up; with it empty, every guild member may sign in.
- With a bot token set, "sync now" removes the owned Roles of every linked user who left the guild or no longer holds the mapped or required Discord role, adds Roles for newly held Discord roles, and changes nothing for a user whose lookup failed or when the guild cannot be read.
- An administrator's test sign-in reports, line by line, whether the credentials, redirect URI, guild and roles work, and changes nothing.
- No new environment variable; guild and credentials are edited at `/admin/plugins`; the client secret is encrypted at rest when an encryption key is set.

## §16 Open questions and recorded decisions

### OQ-1: Is sync only at Discord sign-in acceptable?

Options were sync only at Discord sign-in, or prompt removal through a bot. **Confirmed (revised 2026-12-11).** Sync runs on the triggers listed in §0, which include the administrator's "sync now" (§7.8) when a bot token is set. There is no automatic sync: without a press, the window is unbounded for an active session and for non-Discord sign-in (§13.1). Gateway events and a periodic job stay out of scope (§14.3).

### OQ-2: Generic seam or Discord-only?

**Confirmed.** A generic seam: one optional SDK field, one rejection member, one declaration flag and one core service, with the provider being the driver name. Both `oauth2` and `oidc` drivers can report `externalRoles` and declare `syncsExternalRoles`; the rejection member serves `oauth2` drivers only (§5.2).

### OQ-3: Provenance model

Options were Role-level ownership or a per-membership origin marker. **Confirmed.** Role-level ownership, scoped as in §8.1; the marker is rejected in §14.1.

### OQ-4: Mapping a Role that already has members

**Confirmed.** Allowed with an explicit confirmation that is part of the request fingerprint; existing members are reconciled as each user next signs in with Discord, and administrator add and remove on an owned Role is refused (§8).

### OQ-5: Sync failure policy

**Confirmed.** The session is still issued when a delta is refused or fails; skipped deltas are structured log records and not audit rows; the next sign-in converges (§7.3).

### OQ-6: New accounts

**Confirmed.** The pending-registration snapshot carries the bounded `externalRoles`, refreshed on the reissue branches, and applied when registration completes in the `active` outcome (§7.5).

### OQ-7: Audit actor

**Confirmed.** The actor is the signing-in user; kinds stay `membership.add` and `membership.remove`, marked by the detail code `external-sync-<provider>` (§11).

### OQ-8: Registration policy for Discord

**Confirmed.** Just-in-time account creation follows the existing registration modes. A Discord account with an unverified or missing email cannot be created just in time (§6, §12).

### OQ-9: Release line for the implementation specs

**Confirmed (2026-12-11).** The implementation lands on a new `dev-2.2` line, cut from `dev-2.1` and registered in `.claude/scripts/release-line.sh` (`KNOWN_LINES`) and in the release-line list of `.claude/skills/_shared/spec-contract.md`. The phase specs use `release_line: dev-2.2`.

### OQ-10: Role names in the admin UI

**Confirmed (revised 2026-12-11).** With the optional bot token, roles are picked by name; without it, role IDs plus a local label (§10).

### OQ-11: Amend RFC-0026 or a new RFC

**Confirmed.** This RFC is new and cites RFC-0014 and RFC-0026 §19. At most a one-line cross-reference is added to those RFCs; RFC-0026 is not revised.

### OQ-12: What happens to owned-Role memberships when a user's Discord identity is unlinked?

**Confirmed.** Both unlink paths, self-service and administrator, run an empty-report sync from `removeIdentityAndJournal` (§7.7).

### OQ-13: Discord API details to confirm before the plugin is specified

**Open, and a precondition for `notAMember`.** Discord's reference for `GET /users/@me/guilds/{guild.id}/member` documents the scope but no error response for a person outside the guild, so this is confirmed against the real API, not the documentation, before phase 2 is specified: the response shape under `guilds.members.read`, the response for a non-member versus a wrong or deleted guild (§6 relies on them to tell a departure from a wrong guild ID), the semantics of `pending`, whether the authorization endpoint accepts PKCE, the error codes of `GET /guilds/{guildId}/members/{userId}` with a bot token for an unknown member versus an unknown guild, and whether that call needs the privileged Server Members intent (§7.8), whether the client-credentials grant answers a valid and an invalid secret differently (§6.1's save check relies on it; if not, the save check is dropped and only the test sign-in remains), and the per-guild role limit behind the 250-entry bound. If the two 404 cases cannot be told apart, `notAMember` is not specified and the guild-leave sync of §7.4 is dropped. A different limit only changes a constant.

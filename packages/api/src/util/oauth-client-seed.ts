import { CROWI_MCP_CLIENT_ID, isExplicitPermissionScope, ISSUABLE_SCOPES } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { CROWI_MCP_REDIRECT_URIS, CROWI_MCP_SCOPES } from 'src/service/oauth-client-record';

const debug = Debug('crowi:util:oauth-client-seed');

/**
 * RFC-0010 Phase 3 — seed the first-party `crowi-cli` OAuth client.
 * RFC-0016 Phase 0 — seed the first-party, **trusted** `crowi-ios` OAuth
 * client alongside it.
 *
 * Idempotent boot step (PHASE3-Q2): `$setOnInsert` only writes on the very
 * first run, so re-running boot — or upgrading an instance that already
 * has the row — never clobbers an operator's later edits to the client.
 * Modelled on the other boot-time init steps (it runs alongside the
 * migration framework's `runBootMigrations`, but stays framework-external
 * per RFC-0008 §12.6 — OAuth client seeding is a seed, not a migration).
 *
 * `crowi-cli` is a **public** client (no secret, PKCE-only). Its
 * `redirectUris` list the loopback hosts; the per-login ephemeral port is
 * matched at request time by `util/oauth-redirect-uri.ts`. It may request
 * any issuable scope (catalog minus `admin:*`).
 *
 * `crowi-ios` is also public/PKCE-only, but is `trusted: true`
 * (RFC-0016 §4.4/§14): its single `redirectUris` entry is the exact
 * custom-scheme callback the iOS app uses, which `util/oauth-redirect-uri.ts`
 * only accepts for a client that is both trusted and first-party, and its
 * `trusted` flag lets the web authorize page skip the consent screen
 * (`hono/handlers/oauth.ts` / the `/oauth/authorize` web page). It shares
 * the same issuable-scope catalog as `crowi-cli`, minus the explicit
 * permission scopes, except `page-access:propose`. A trusted client skips
 * consent for ordinary scopes, but the web authorize page always shows the
 * consent screen when an explicit scope is requested, so
 * `page-access:propose` only reaches the app once the user presses allow.
 * `roles:read` / `roles:propose` stay out of reach of the app.
 *
 * `crowi-mcp` is the public/PKCE-only client local MCP tools (Claude Code,
 * Codex, ...) name with a loopback redirect. Its tokens only work for MCP. The
 * row only gives sessions and revocation a client to name: its trust,
 * redirects and scopes are fixed in `service/oauth-client-record.ts`, which
 * this seed shares, so editing the row never widens what it can obtain.
 *
 * An existing `crowi-cli` row whose `allowedScopes` is exactly the 14
 * scopes that predate the explicit permission scopes gets the three new
 * ones added once. A row an operator narrowed or extended no longer
 * matches that filter and is left alone, and after the addition the
 * `$size` no longer matches, so a restart is a no-op.
 *
 * Every seeded first-party row of these clients also gets the feed scopes
 * added (RFC-0027 §9), so one an operator removed comes back at the next boot.
 */
const CROWI_CLI_CLIENT_ID = 'crowi-cli';
const CROWI_IOS_CLIENT_ID = 'crowi-ios';

const PRE_EXPLICIT_SCOPES = [
  'read',
  'write',
  'pages:read',
  'pages:write',
  'comments:read',
  'comments:write',
  'bookmarks:read',
  'bookmarks:write',
  'attachments:read',
  'attachments:write',
  'notifications:read',
  'notifications:write',
  'profile:read',
  'profile:write',
] as const;

const IOS_PAGE_ACCESS_PROPOSE_SCOPE = 'page-access:propose';

const EXPLICIT_ISSUABLE_SCOPES = ISSUABLE_SCOPES.filter(isExplicitPermissionScope);
const FEED_SCOPES = ['feeds:read', 'feeds:write'] as const;

interface OAuthClientSeedSpec {
  clientId: string;
  name: string;
  redirectUris: string[];
  trusted: boolean;
  allowedScopes: readonly string[];
}

const SEED_SPECS: readonly OAuthClientSeedSpec[] = [
  { clientId: CROWI_CLI_CLIENT_ID, name: 'Crowi CLI', redirectUris: ['http://127.0.0.1', 'http://localhost'], trusted: false, allowedScopes: ISSUABLE_SCOPES },
  {
    clientId: CROWI_IOS_CLIENT_ID,
    name: 'Crowi for iOS',
    redirectUris: ['crowi-ios://callback'],
    trusted: true,
    allowedScopes: ISSUABLE_SCOPES.filter((scope) => !isExplicitPermissionScope(scope) || scope === IOS_PAGE_ACCESS_PROPOSE_SCOPE),
  },
  {
    clientId: CROWI_MCP_CLIENT_ID,
    name: 'MCP client (Claude Code, Codex, etc.)',
    redirectUris: [...CROWI_MCP_REDIRECT_URIS],
    trusted: false,
    allowedScopes: CROWI_MCP_SCOPES,
  },
];

export async function runOAuthClientSeed(crowi: Crowi): Promise<void> {
  const OAuthClient = crowi.model('OAuthClient');

  for (const spec of SEED_SPECS) {
    const result = await OAuthClient.updateOne(
      { clientId: spec.clientId },
      {
        $setOnInsert: {
          clientId: spec.clientId,
          name: spec.name,
          type: 'public',
          secretHash: null,
          redirectUris: spec.redirectUris,
          allowedScopes: [...spec.allowedScopes],
          firstParty: true,
          trusted: spec.trusted,
          source: 'seeded',
          status: 'active',
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );

    if ((result as { upsertedCount?: number }).upsertedCount) {
      console.log(`[crowi] Seeded first-party OAuth client '${spec.clientId}'.`);
    } else {
      debug(`${spec.clientId} client already present — nothing to seed`);
    }
  }

  const extended = await OAuthClient.updateOne(
    { clientId: CROWI_CLI_CLIENT_ID, firstParty: true, trusted: false, allowedScopes: { $all: [...PRE_EXPLICIT_SCOPES], $size: PRE_EXPLICIT_SCOPES.length } },
    { $addToSet: { allowedScopes: { $each: [...EXPLICIT_ISSUABLE_SCOPES] } } },
  );
  if (extended.modifiedCount) {
    console.log(`[crowi] Added the explicit permission scopes to OAuth client '${CROWI_CLI_CLIENT_ID}'.`);
  }

  // Before the feed scopes: they change the size this filter matches on.
  const iosExtended = await OAuthClient.updateOne(
    { clientId: CROWI_IOS_CLIENT_ID, firstParty: true, trusted: true, allowedScopes: { $all: [...PRE_EXPLICIT_SCOPES], $size: PRE_EXPLICIT_SCOPES.length } },
    { $addToSet: { allowedScopes: IOS_PAGE_ACCESS_PROPOSE_SCOPE } },
  );
  if (iosExtended.modifiedCount) {
    console.log(`[crowi] Added '${IOS_PAGE_ACCESS_PROPOSE_SCOPE}' to OAuth client '${CROWI_IOS_CLIENT_ID}'.`);
  }

  const withFeeds = await OAuthClient.updateMany(
    { source: 'seeded', firstParty: true, clientId: { $in: SEED_SPECS.map((spec) => spec.clientId) } },
    { $addToSet: { allowedScopes: { $each: [...FEED_SCOPES] } } },
  );
  if (withFeeds.modifiedCount) {
    console.log(`[crowi] Added the feed scopes to ${withFeeds.modifiedCount} first-party OAuth client(s).`);
  }
}

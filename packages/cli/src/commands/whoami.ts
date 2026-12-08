import type { TokenMeResponse } from '@crowi/api-contract';
import type { Command } from 'commander';

import { authedFetch } from '../lib/http';
import { render, table } from '../lib/output';
import { requireProfile } from './_shared';

/**
 * The `GET /api/auth/me` response, as a partial view of the public `TokenMeResponse`: the CLI accepts extra and
 * missing fields so a newer CLI still reads an older server (which sends no `credential`).
 */
type AuthMeResponse = { user?: Partial<TokenMeResponse['user']>; credential?: TokenMeResponse['credential'] };

/**
 * `crowi whoami` — print the signed-in user and the credential the server
 * authenticated for this request (kind and scopes). Uses `GET /api/auth/me`
 * (not scope-guarded), so it works under the default `pages:read pages:write`
 * token; without `profile:read` the server omits the email, shown as `-`. The
 * stored profile and its saved scope are shown beside it, never merged: the
 * server's view is what the next request is judged by.
 */
export function registerWhoami(program: Command): void {
  program
    .command('whoami')
    .description('Show the signed-in user and active profile')
    .action(async (_options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const body = await authedFetch<AuthMeResponse>(profile, 'GET', '/auth/me');
      const user = body.user ?? {};

      const credential = body.credential ?? null;

      render(
        { profile: profile.alias, endpoint: profile.endpoint, scope: profile.tokens?.scope, user, credential },
        () => {
          const rows: Array<[string, string]> = [
            ['user', user.username ?? user.id ?? '(unknown)'],
            ['email', user.email ?? '-'],
            ['name', user.name ?? '-'],
            ['profile', profile.alias],
            ['endpoint', profile.endpoint],
            ['stored scope', profile.tokens?.scope ?? '-'],
            ['credential', credential ? credential.kind : 'unknown (older server)'],
            ['server scopes', credential ? (credential.scopes.length > 0 ? credential.scopes.join(' ') : '-') : 'unknown (older server)'],
          ];
          if (user.admin) {
            rows.push(['admin', 'yes']);
          }
          return `${table(rows)}\n\nAccess overview: crowi access me`;
        },
        globals,
      );
    });
}

import type { PageListRow } from '@crowi/api-contract';
import type { Command } from 'commander';

import { type GlobalOptions, getGlobalOptions } from '../cli';
import { loadConfig, type Profile, resolveProfile } from '../lib/config';
import { CliError, EXIT } from '../lib/http';

/**
 * Re-throw an error, but when it is an OAuth `INSUFFICIENT_SCOPE` / 403
 * failure (the Phase 2 commands need scopes outside the default login set —
 * `comments:*` / `attachments:*` / `bookmarks:*`), replace the raw API
 * message with an actionable "re-login with --scope" hint. `neededScope` is
 * the space-delimited scope(s) the command requires.
 */
export function rethrowScopeHint(err: unknown, neededScope: string): never {
  if (err instanceof CliError && (err.apiCode === 'INSUFFICIENT_SCOPE' || err.status === 403)) {
    throw new CliError(`your token lacks the required scope — re-login granting it: \`crowi login --scope "${neededScope}"\``, {
      exitCode: EXIT.FORBIDDEN,
      apiCode: err.apiCode,
      status: err.status,
    });
  }
  throw err;
}

/** Re-login scope string: keeps the default scopes and adds `roles:read`. */
export const ROLES_READ_LOGIN_SCOPE = 'pages:read pages:write roles:read';

/** Re-login scope string for the feed commands: keeps the default scopes (reading items also needs `pages:read`). */
export const FEED_LOGIN_SCOPE = 'pages:read pages:write feeds:read feeds:write';

/**
 * {@link rethrowScopeHint} for the feed commands, which answer `403` for two reasons: only `INSUFFICIENT_SCOPE`
 * becomes the re-login hint, so the owner-only `403` keeps the server's message.
 */
export function rethrowFeedScopeHint(err: unknown, neededScope: string): never {
  if (err instanceof CliError && err.apiCode === 'INSUFFICIENT_SCOPE') {
    rethrowScopeHint(err, neededScope);
  }
  throw err;
}

/**
 * Re-throw an error, but when the server answers 409 POLICY_MODEL_REQUIRED
 * (page-level permissions are not in effect on this server) replace it with
 * an exit-7 "unavailable" message. Call it only for the permission read
 * commands.
 */
export function rethrowPolicyModelHint(err: unknown): never {
  if (err instanceof CliError && err.apiCode === 'POLICY_MODEL_REQUIRED') {
    throw new CliError('page-level permissions are not in effect on this server (the permission model is not enabled)', {
      exitCode: EXIT.UNAVAILABLE,
      apiCode: err.apiCode,
      status: err.status,
    });
  }
  throw err;
}

/**
 * Error mapping shared by the permission read commands: an INSUFFICIENT_SCOPE
 * answer becomes the re-login hint (other 403s such as ADMIN_REQUIRED keep
 * the server message), and POLICY_MODEL_REQUIRED becomes the exit-7 hint.
 */
export function rethrowPermissionReadError(err: unknown, neededScope: string | null): never {
  if (neededScope !== null && err instanceof CliError && err.apiCode === 'INSUFFICIENT_SCOPE') {
    rethrowScopeHint(err, neededScope);
  }
  rethrowPolicyModelHint(err);
}

/**
 * Re-throw an error, but when it is a 404 on an endpoint this (newer) CLI
 * knows yet an older Crowi instance may lack, replace the generic not-found
 * with an actionable "this instance may not support <command>" hint
 * (RFC-0012 §3.4 degrade-on-404). Mirrors {@link rethrowScopeHint}.
 *
 * Use this only on routes ABOVE the v2 floor (e.g. `POST /pages/rename-subtree`).
 * A missing route answers no API code, so `PAGE_NOT_FOUND` proves the route exists
 * and keeps the server's message. `commandName` names the command in the hint.
 */
export function rethrowNewerEndpointHint(err: unknown, commandName: string): never {
  if (err instanceof CliError && err.status === 404 && err.apiCode !== 'PAGE_NOT_FOUND') {
    throw new CliError(`this Crowi instance may not support \`${commandName}\` (requires a newer Crowi version).`, {
      exitCode: EXIT.NOT_FOUND,
      apiCode: err.apiCode,
      status: err.status,
    });
  }
  throw err;
}

/**
 * Resolve the profile + global options a command should act on, requiring a
 * usable access token. Throws a {@link CliError} (exit 2) when no profile
 * resolves or it has no token — every authenticated command funnels through
 * here so the "run `crowi login` first" message is consistent.
 */
export function requireProfile(command: Command): { profile: Profile; globals: GlobalOptions } {
  const globals = getGlobalOptions(command);
  const config = loadConfig();
  const profile = resolveProfile(config, { profile: globals.profile, url: globals.url, token: globals.token });
  if (!profile) {
    throw new CliError('not signed in — run `crowi login <url>` first', { exitCode: EXIT.UNAUTHENTICATED });
  }
  if (!profile.tokens?.accessToken) {
    throw new CliError(`profile "${profile.alias}" has no access token — run \`crowi login\` first`, { exitCode: EXIT.UNAUTHENTICATED });
  }
  return { profile, globals };
}

/** What a logically deleted account is called where its blank profile cannot be shown. */
export const DELETED_USER_LABEL = '(deleted user)';

/** Only the list row fields the CLI renders; everything else is read leniently. */
export type ListedPage = Partial<Pick<PageListRow, '_id' | 'path' | 'updatedAt' | 'lastUpdateUser' | 'backlinkCount'>>;

export interface PageDisplayRow {
  path: string;
  updatedAt: string;
  lastUpdateUser: string;
  _id: string;
  backlinkCount?: number;
}

export const PAGE_DISPLAY_COLUMNS = ['path', 'updatedAt', 'lastUpdateUser', '_id'];

const nonEmptyString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** One listed page as the flat strings the table / human / template views print. */
export function toPageDisplayRow(page: ListedPage): PageDisplayRow {
  const updatedAtRaw: unknown = page.updatedAt;
  const updatedAtMs = typeof updatedAtRaw === 'string' ? Date.parse(updatedAtRaw) : Number.NaN;

  const updater: unknown = page.lastUpdateUser;
  let updaterName = '';
  if (typeof updater === 'string') {
    updaterName = updater;
  } else if (updater !== null && typeof updater === 'object') {
    const record = updater as Record<string, unknown>;
    updaterName =
      record.deleted === true ? DELETED_USER_LABEL : (nonEmptyString(record.username) ?? nonEmptyString(record.name) ?? nonEmptyString(record._id) ?? '');
  }

  return {
    path: typeof page.path === 'string' ? page.path : '',
    updatedAt: Number.isNaN(updatedAtMs) ? '' : new Date(updatedAtMs).toISOString(),
    lastUpdateUser: updaterName,
    _id: typeof page._id === 'string' ? page._id : '',
    ...(typeof page.backlinkCount === 'number' ? { backlinkCount: page.backlinkCount } : {}),
  };
}

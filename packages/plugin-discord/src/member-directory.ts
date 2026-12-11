import type {
  ExternalDirectoryFailureReason,
  ExternalGroupRole,
  ExternalMemberDirectory,
  ExternalMemberLookup,
  ExternalRoleListResult,
  PluginConfigVerificationOptions,
  PluginConfigVerificationResult,
  ReadonlyDeep,
  VerificationFailureReason,
} from '@crowi/plugin-api';
import {
  DISCORD_API_BASE,
  DISCORD_REQUEST_TIMEOUT_MS,
  type DiscordFetch,
  isDiscordGuildMember,
  isRecord,
  lacksRequiredRole,
  parseJson,
  SNOWFLAKE_PATTERN,
  sanitizeName,
} from './discord-api';
import type { DiscordConfig } from './index';
import { verifyDiscordClientCredentials } from './verify';

/** The longest `retry_after` of a 429 worth waiting out; anything longer is reported as rate-limited. */
export const DISCORD_RETRY_AFTER_MAX_MS = 2_000;
/** Discord's JSON error codes, which tell "not in the server" apart from "no such server". */
export const DISCORD_UNKNOWN_MEMBER = 10007;
export const DISCORD_UNKNOWN_GUILD = 10004;

const ROLE_NAME_MAX_CODE_POINTS = 100;

export interface DiscordDirectoryConfig {
  guildId: string;
  botToken: string;
  requiredRoleIds: readonly string[];
}

interface DiscordDirectoryDeps {
  fetch: DiscordFetch;
  sleep?: (ms: number) => Promise<void>;
}

interface DiscordReply {
  status: number;
  body: string;
}

interface DiscordRole {
  id: string;
  name: string;
  position?: unknown;
}

function failed(reason: ExternalDirectoryFailureReason): { kind: 'failed'; reason: ExternalDirectoryFailureReason } {
  return { kind: 'failed', reason };
}

function isUsable(config: DiscordDirectoryConfig | null): config is DiscordDirectoryConfig {
  return config !== null && config.botToken !== '' && SNOWFLAKE_PATTERN.test(config.guildId);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `null` when no response could be received. */
async function send(path: string, botToken: string, fetchImpl: DiscordFetch): Promise<DiscordReply | null> {
  try {
    const response = await fetchImpl(`${DISCORD_API_BASE}${path}`, {
      headers: { authorization: `Bot ${botToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });
    return { status: response.status, body: await response.text() };
  } catch {
    return null;
  }
}

function retryAfterMs(body: string): number | null {
  const value = parseJson(body)?.value;
  if (!isRecord(value) || typeof value.retry_after !== 'number' || !(value.retry_after >= 0)) return null;
  return value.retry_after * 1000;
}

/** One request, repeated once when Discord asks for a short enough pause. */
async function botGet(path: string, botToken: string, deps: DiscordDirectoryDeps): Promise<DiscordReply | null> {
  const reply = await send(path, botToken, deps.fetch);
  if (reply?.status !== 429) return reply;
  const pause = retryAfterMs(reply.body);
  if (pause === null || pause > DISCORD_RETRY_AFTER_MAX_MS) return reply;
  await (deps.sleep ?? wait)(pause);
  return send(path, botToken, deps.fetch);
}

function failureReasonOf(status: number): ExternalDirectoryFailureReason {
  if (status === 401 || status === 403) return 'auth-failed';
  if (status === 404) return 'resource-missing';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'unreachable';
  return 'unknown';
}

function isUnknownMember(reply: DiscordReply): boolean {
  const value = parseJson(reply.body)?.value;
  return reply.status === 404 && isRecord(value) && value.code === DISCORD_UNKNOWN_MEMBER;
}

function gateOf(roles: readonly string[], pending: boolean, requiredRoleIds: readonly string[]): 'admitted' | 'required-role-missing' | 'pending' {
  // A missing required role wins over pending: it is the one that empties the member's report.
  if (lacksRequiredRole(roles, requiredRoleIds)) return 'required-role-missing';
  return pending ? 'pending' : 'admitted';
}

function isDiscordRole(value: unknown): value is DiscordRole {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string';
}

function positionOf(role: DiscordRole): number {
  return typeof role.position === 'number' ? role.position : 0;
}

function toGroupRoles(roles: readonly DiscordRole[], guildId: string): ExternalGroupRole[] {
  return (
    roles
      // `@everyone` shares the server's ID and never appears in a member's roles, so mapping it would do nothing.
      .filter((role) => role.id !== guildId)
      .sort((a, b) => positionOf(b) - positionOf(a) || a.id.localeCompare(b.id, 'en', { numeric: true }))
      .map((role) => ({ id: role.id, name: sanitizeName(role.name, ROLE_NAME_MAX_CODE_POINTS) || role.id }))
  );
}

/**
 * Look members and roles up with the application's bot token. The config is
 * read on every call, so an admin's change applies without a restart. Never
 * throws, and answers `not-a-member` only when Discord says exactly that: it
 * removes the user from every synced Role.
 */
export function createDiscordMemberDirectory(readConfig: () => DiscordDirectoryConfig | null, deps: DiscordDirectoryDeps): ExternalMemberDirectory {
  return {
    isConfigured: () => isUsable(readConfig()),

    async lookupMember(providerUserId: string): Promise<ExternalMemberLookup> {
      const config = readConfig();
      if (!isUsable(config)) return failed('not-configured');
      if (!SNOWFLAKE_PATTERN.test(providerUserId)) return failed('malformed');

      const reply = await botGet(`/guilds/${config.guildId}/members/${providerUserId}`, config.botToken, deps);
      if (reply === null) return failed('unreachable');
      if (isUnknownMember(reply)) return { kind: 'not-a-member' };
      if (reply.status !== 200) return failed(failureReasonOf(reply.status));

      const member = parseJson(reply.body)?.value;
      if (!isDiscordGuildMember(member)) return failed('malformed');
      return { kind: 'member', externalRoles: member.roles, gate: gateOf(member.roles, member.pending === true, config.requiredRoleIds) };
    },

    async listRoles(): Promise<ExternalRoleListResult> {
      const config = readConfig();
      if (!isUsable(config)) return failed('not-configured');

      const reply = await botGet(`/guilds/${config.guildId}/roles`, config.botToken, deps);
      if (reply === null) return failed('unreachable');
      if (reply.status !== 200) return failed(failureReasonOf(reply.status));

      const roles = parseJson(reply.body)?.value;
      if (!Array.isArray(roles) || !roles.every(isDiscordRole)) return failed('malformed');
      return { kind: 'ok', roles: toGroupRoles(roles, config.guildId) };
    },
  };
}

const VERIFICATION_REASONS: Record<ExternalDirectoryFailureReason, VerificationFailureReason> = {
  'not-configured': 'resource-missing',
  'resource-missing': 'resource-missing',
  'auth-failed': 'auth-failed',
  unreachable: 'unreachable',
  'rate-limited': 'unreachable',
  malformed: 'unknown',
  unknown: 'unknown',
};

/** Can the bot read the server's roles, and does every required role exist there? Never throws. */
export async function verifyDiscordBot(config: DiscordDirectoryConfig, deps: DiscordDirectoryDeps): Promise<PluginConfigVerificationResult> {
  try {
    const result = await createDiscordMemberDirectory(() => config, deps).listRoles();
    if (result.kind === 'failed') return { status: 'failed', reason: VERIFICATION_REASONS[result.reason] };
    const existing = new Set(result.roles.map((role) => role.id));
    return config.requiredRoleIds.every((roleId) => existing.has(roleId)) ? { status: 'ok' } : { status: 'failed', reason: 'resource-missing' };
  } catch {
    return { status: 'failed', reason: 'unknown' };
  }
}

/** The save-time check: the client credentials first, then the bot when a token is set (it is optional). */
export async function verifyDiscordConfig(
  config: ReadonlyDeep<DiscordConfig>,
  options: PluginConfigVerificationOptions,
  deps: DiscordDirectoryDeps,
): Promise<PluginConfigVerificationResult> {
  const client = await verifyDiscordClientCredentials(config, options, deps);
  if (client.status !== 'ok' || !config.botToken) return client;
  return verifyDiscordBot(config, deps);
}

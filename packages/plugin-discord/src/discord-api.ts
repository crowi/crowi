import type { AuthProfile, AuthVerifyResult } from '@crowi/plugin-api';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';
export const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
export const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token';
export const DISCORD_REQUEST_TIMEOUT_MS = 5_000;
export const SNOWFLAKE_PATTERN = /^[0-9]{17,20}$/;

const ROLE_ID_PATTERN = /^[0-9]{1,20}$/;
const AVATAR_HASH_PATTERN = /^(?:a_)?[0-9a-f]{32}$/;
/** Control characters (`Cc`) plus the bidirectional embedding / override / isolate characters. */
const UNSAFE_NAME_CHARACTERS = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
const DISPLAY_NAME_MAX_CODE_POINTS = 32;

export type DiscordFetch = typeof fetch;

export type DiscordRejectReason =
  | 'discord-guild-not-configured'
  | 'discord-user-request-failed'
  | 'discord-member-request-failed'
  | 'discord-malformed-response'
  | 'discord-member-pending'
  | 'discord-required-role-missing';

interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  email?: string | null;
  verified?: boolean;
}

interface DiscordGuildMember {
  roles: string[];
  pending?: boolean;
}

function reject(reason: DiscordRejectReason): AuthVerifyResult {
  return { ok: false, reason };
}

/**
 * `null` when no 2xx body could be received. The status and body of a refusal
 * are deliberately never read: every one of them rejects the sign-in the same
 * way.
 */
async function getBody(path: string, accessToken: string, fetchImpl: DiscordFetch): Promise<string | null> {
  try {
    const response = await fetchImpl(`${DISCORD_API_BASE}${path}`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

export function parseJson(body: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(body) };
  } catch {
    return null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isDiscordUser(value: unknown): value is DiscordUser {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    SNOWFLAKE_PATTERN.test(value.id) &&
    typeof value.username === 'string' &&
    isOptionalString(value.global_name) &&
    isOptionalString(value.avatar) &&
    isOptionalString(value.email) &&
    isOptionalBoolean(value.verified)
  );
}

/**
 * One bad role entry invalidates the whole member: a list with entries dropped
 * would be taken as a true report and remove the user from Roles.
 */
export function isDiscordGuildMember(value: unknown): value is DiscordGuildMember {
  return (
    isRecord(value) &&
    Array.isArray(value.roles) &&
    value.roles.every((role) => typeof role === 'string' && ROLE_ID_PATTERN.test(role)) &&
    isOptionalBoolean(value.pending)
  );
}

export function sanitizeName(raw: string, maxCodePoints: number): string {
  const cleaned = raw.replace(UNSAFE_NAME_CHARACTERS, '').trim();
  // `Array.from` splits by code point, so a surrogate pair is never cut in half.
  return Array.from(cleaned).slice(0, maxCodePoints).join('').trim();
}

export function sanitizeDisplayName(raw: string): string {
  return sanitizeName(raw, DISPLAY_NAME_MAX_CODE_POINTS);
}

/** An empty requirement admits everyone. */
export function lacksRequiredRole(roles: readonly string[], requiredRoleIds: readonly string[]): boolean {
  return requiredRoleIds.length > 0 && !requiredRoleIds.some((roleId) => roles.includes(roleId));
}

function buildProfile(user: DiscordUser, member: DiscordGuildMember): AuthProfile {
  const profile: AuthProfile = { providerUserId: user.id, externalRoles: member.roles };
  if (user.verified === true && user.email) profile.email = user.email;
  const name = sanitizeDisplayName(user.global_name ?? '') || sanitizeDisplayName(user.username);
  if (name) profile.name = name;
  if (user.avatar && AVATAR_HASH_PATTERN.test(user.avatar)) {
    profile.imageUrl = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`;
  }
  return profile;
}

/**
 * Turn a user's access token into a sign-in decision for one guild. Never
 * throws, and never reports an empty role list for a member it could not read:
 * `externalRoles: []` would remove every synced membership.
 */
export async function fetchDiscordProfile(
  input: { accessToken: string; guildId: string; requiredRoleIds: readonly string[] },
  deps: { fetch: DiscordFetch },
): Promise<AuthVerifyResult> {
  const { accessToken, guildId, requiredRoleIds } = input;
  if (!SNOWFLAKE_PATTERN.test(guildId)) return reject('discord-guild-not-configured');

  const userBody = await getBody('/users/@me', accessToken, deps.fetch);
  const userJson = userBody === null ? null : parseJson(userBody);
  if (!userJson) return reject('discord-user-request-failed');
  const user = userJson.value;
  if (!isDiscordUser(user)) return reject('discord-malformed-response');

  const memberBody = await getBody(`/users/@me/guilds/${guildId}/member`, accessToken, deps.fetch);
  if (memberBody === null) return reject('discord-member-request-failed');
  const member = parseJson(memberBody)?.value;
  if (!isDiscordGuildMember(member)) return reject('discord-malformed-response');

  if (member.pending === true) return reject('discord-member-pending');
  if (lacksRequiredRole(member.roles, requiredRoleIds)) return reject('discord-required-role-missing');

  return { ok: true, profile: buildProfile(user, member) };
}

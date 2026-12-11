import type { AuthProfile, AuthProfileInspection, AuthVerifyResult, ExternalDirectoryFailureReason } from '@crowi/plugin-api';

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

/** `status` is absent when no response could be received. */
type UserTokenReply = { ok: true; body: string } | { ok: false; status?: number };

/**
 * The body of a refusal is never read, and its status never changes the
 * sign-in decision: every refusal rejects the same way. The status only
 * explains the failure to an administrator.
 */
async function getBody(path: string, accessToken: string, fetchImpl: DiscordFetch): Promise<UserTokenReply> {
  try {
    const response = await fetchImpl(`${DISCORD_API_BASE}${path}`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, body: await response.text() };
  } catch {
    return { ok: false };
  }
}

export function failureReasonOf(status: number): ExternalDirectoryFailureReason {
  if (status === 401 || status === 403) return 'auth-failed';
  if (status === 404) return 'resource-missing';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'unreachable';
  return 'unknown';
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
function lacksRequiredRole(roles: readonly string[], requiredRoleIds: readonly string[]): boolean {
  return requiredRoleIds.length > 0 && !requiredRoleIds.some((roleId) => roles.includes(roleId));
}

export function gateOf(roles: readonly string[], pending: boolean, requiredRoleIds: readonly string[]): 'admitted' | 'required-role-missing' | 'pending' {
  // A missing required role wins over pending: finishing the screening would not let the member in.
  if (lacksRequiredRole(roles, requiredRoleIds)) return 'required-role-missing';
  return pending ? 'pending' : 'admitted';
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

export interface DiscordSignInInput {
  accessToken: string;
  guildId: string;
  requiredRoleIds: readonly string[];
}

/**
 * Turn a user's access token into a sign-in decision for one guild, with the
 * membership it was based on. Never throws, and never reports an empty role
 * list for a member it could not read: `externalRoles: []` would remove every
 * synced membership.
 */
export async function inspectDiscordProfile(input: DiscordSignInInput, deps: { fetch: DiscordFetch }): Promise<AuthProfileInspection> {
  const { accessToken, guildId, requiredRoleIds } = input;
  const required = requiredRoleIds.length > 0 ? { requiredExternalRoles: [...requiredRoleIds] } : {};
  const refuse = (reason: DiscordRejectReason, group?: AuthProfileInspection['group']): AuthProfileInspection => ({
    result: reject(reason),
    ...(group ? { group } : {}),
    ...required,
  });

  if (!SNOWFLAKE_PATTERN.test(guildId)) return refuse('discord-guild-not-configured');

  const userReply = await getBody('/users/@me', accessToken, deps.fetch);
  const userJson = userReply.ok ? parseJson(userReply.body) : null;
  if (!userJson) return refuse('discord-user-request-failed');
  const user = userJson.value;
  if (!isDiscordUser(user)) return refuse('discord-malformed-response');

  const memberReply = await getBody(`/users/@me/guilds/${guildId}/member`, accessToken, deps.fetch);
  if (!memberReply.ok) {
    const reason = memberReply.status === undefined ? 'unreachable' : failureReasonOf(memberReply.status);
    return refuse('discord-member-request-failed', { kind: 'failed', reason });
  }
  const member = parseJson(memberReply.body)?.value;
  if (!isDiscordGuildMember(member)) return refuse('discord-malformed-response', { kind: 'failed', reason: 'malformed' });

  const gate = gateOf(member.roles, member.pending === true, requiredRoleIds);
  const group = { kind: 'member' as const, externalRoles: member.roles, gate };
  if (gate === 'required-role-missing') return refuse('discord-required-role-missing', group);
  if (gate === 'pending') return refuse('discord-member-pending', group);

  return { result: { ok: true, profile: buildProfile(user, member) }, group, ...required };
}

/** The sign-in decision of `inspectDiscordProfile` alone. */
export async function fetchDiscordProfile(input: DiscordSignInInput, deps: { fetch: DiscordFetch }): Promise<AuthVerifyResult> {
  return (await inspectDiscordProfile(input, deps)).result;
}

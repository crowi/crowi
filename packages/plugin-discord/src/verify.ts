import type { PluginConfigVerificationOptions, PluginConfigVerificationResult, VerificationFailureReason } from '@crowi/plugin-api';
import { DISCORD_REQUEST_TIMEOUT_MS, DISCORD_TOKEN_URL, type DiscordFetch } from './discord-api';

/** Left between our own timeout and the caller's, so our classification arrives before it gives up. */
const CALLER_TIMEOUT_MARGIN_MS = 1_000;

function failed(reason: VerificationFailureReason): PluginConfigVerificationResult {
  return { status: 'failed', reason };
}

function hasAccessToken(body: string): boolean {
  try {
    return typeof (JSON.parse(body) as { access_token?: unknown } | null)?.access_token === 'string';
  } catch {
    return false;
  }
}

/**
 * Ask Discord whether it accepts the client ID and secret, using the client
 * credentials grant. The token it returns belongs to the application's owner
 * and is discarded. Never throws.
 */
export async function verifyDiscordClientCredentials(
  input: { clientId: string; clientSecret: string },
  options: PluginConfigVerificationOptions,
  deps: { fetch: DiscordFetch },
): Promise<PluginConfigVerificationResult> {
  const { clientId, clientSecret } = input;
  if (!clientId || !clientSecret) return failed('auth-failed');

  const timeoutMs = Math.max(1, Math.min(options.timeoutMs - CALLER_TIMEOUT_MARGIN_MS, DISCORD_REQUEST_TIMEOUT_MS));
  try {
    const response = await deps.fetch(DISCORD_TOKEN_URL, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      // `identify` only: an application owned by a team is refused any wider
      // scope, which would read as bad credentials.
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'identify' }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401) return failed('auth-failed');
    if (response.status === 429 || response.status >= 500) return failed('unreachable');
    if (!response.ok) return failed('unknown');
    return hasAccessToken(await response.text()) ? { status: 'ok' } : failed('unknown');
  } catch {
    return failed('unreachable');
  }
}

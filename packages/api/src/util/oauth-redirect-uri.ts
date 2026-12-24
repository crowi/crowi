import type { OAuthClientResolution } from 'src/service/oauth-client-resolver';

/**
 * RFC-0010 §Security — redirect_uri validation for the Auth Code flow.
 * RFC-0016 §4.4/§14 — trusted first-party clients may additionally
 * register a custom URI scheme.
 *
 * Three rules, by client source:
 *
 *  - **Trusted first-party custom scheme** (seeded, `trusted` and
 *    `firstParty`): accepted only on an exact string match against one of the
 *    client's `redirectUris` — no normalization, no partial match, no
 *    wildcard. This is the only way a non-http(s) scheme (e.g. the iOS app's
 *    `crowi-ios://callback`) is ever accepted, and it runs before the
 *    http(s)-only guard below.
 *  - **Loopback** (`127.0.0.1` / `localhost`, seeded and `firstParty`):
 *    allowed if the client registered a matching loopback host, *regardless of
 *    port*. Native / CLI clients bind an ephemeral loopback port per login
 *    (RFC 8252 §7.3), so the port cannot be pre-registered; the host match is
 *    the security boundary.
 *  - **Exact match**: the requested URI equals one of the client's
 *    `redirectUris` (string equality), preventing open-redirect to an attacker
 *    origin. This is the only rule an external (`cimd`) client reaches, and
 *    only for `https:`; its `redirectUris` come from the last verified document.
 *
 * Anything that does not parse as a URL is rejected outright (before any
 * of the rules above run).
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

export function isRedirectUriAllowed(client: Pick<OAuthClientResolution, 'redirectUris' | 'trusted' | 'firstParty' | 'source'>, requestedUri: string): boolean {
  let requested: URL;
  try {
    requested = new URL(requestedUri);
  } catch {
    return false;
  }

  if (client.source !== 'seeded') {
    return requested.protocol === 'https:' && client.redirectUris.includes(requestedUri);
  }

  // Trusted first-party custom scheme (RFC-0016 §4.4/§14) — exact string
  // match only. Must run before the http(s)-only guard below, since this
  // is the sole path that admits a non-http(s) scheme.
  if (client.trusted && client.firstParty && client.redirectUris.includes(requestedUri)) {
    return true;
  }

  // Only http(s) callbacks. (Loopback CLI callbacks are http.)
  if (requested.protocol !== 'http:' && requested.protocol !== 'https:') {
    return false;
  }

  if (client.firstParty && isLoopbackHost(requested.hostname)) {
    // Loopback: any registered loopback host of the same hostname matches,
    // ignoring the (ephemeral) port. Path must still match if registered,
    // but the seeded crowi-cli registers bare hosts so any path on the
    // loopback host is accepted.
    return client.redirectUris.some((registered) => {
      try {
        const reg = new URL(registered);
        return isLoopbackHost(reg.hostname) && reg.hostname === requested.hostname && reg.protocol === requested.protocol;
      } catch {
        return false;
      }
    });
  }

  // Otherwise: exact string match against a registered URI.
  return client.redirectUris.includes(requestedUri);
}

/**
 * Builds the redirect URL for an authorization response (success or
 * `access_denied`). Authorization-response parameters are attached here and
 * nowhere else, so a parameter added to every response (e.g. RFC 9207 `iss`)
 * is a one-place change.
 *
 * The caller must already have a true `isRedirectUriAllowed` result for
 * `redirectUri` (which guarantees `new URL` succeeds); this does not validate.
 */
export function buildAuthorizationResponseUri(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

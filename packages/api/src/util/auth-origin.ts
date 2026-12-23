/** Which browser `Origin` may start or finish a two-factor sign-in. */
import type Crowi from 'src/crowi';

const DEVELOPMENT_LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface AuthRequestOrigin {
  origin: string | undefined;
  /** The `Host` header the api received. */
  host: string | undefined;
}

export function isAllowedAuthOrigin(crowi: Pick<Crowi, 'node_env' | 'getBaseUrl' | 'getFederatedAuthPublicUrls'>, request: AuthRequestOrigin): boolean {
  const { origin, host } = request;
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // The pre-auth cookie is `Secure` in production, so a plain-http origin could issue a challenge nobody can finish.
  if (crowi.node_env === 'production' && url.protocol !== 'https:') return false;

  // A request whose `Origin` names the very host it arrived on is same-origin, whatever `CLIENT_URL` says.
  if (host !== undefined && url.host === host.toLowerCase()) return true;

  if (origin === crowi.getBaseUrl() || origin === crowi.getFederatedAuthPublicUrls()?.webUrl) return true;
  return crowi.node_env === 'development' && DEVELOPMENT_LOOPBACK.test(origin);
}

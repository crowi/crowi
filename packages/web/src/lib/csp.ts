/** Request header carrying the per-request nonce from `proxy.ts` to the root layout. */
export const CSP_NONCE_HEADER = 'x-nonce';

export interface AppCspInput {
  nonce: string;
  /** Validated `Host` header value (`normalizeCspHost`), or null to emit no Host-derived token. */
  host: string | null;
  apiUrl: string | null;
  collabUrl: string | null;
  isDev: boolean;
}

// What a CSP host-source can express. Anything else (`;`, `*`, quotes, spaces, IPv6 brackets) could
// splice a directive or another source expression into the header.
const CSP_HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/;

const ORIGIN_PROTOCOLS = ['http:', 'https:', 'ws:', 'wss:'];

export function normalizeCspHost(value: string | null | undefined): string | null {
  const host = value?.toLowerCase();
  return host && CSP_HOST_PATTERN.test(host) ? host : null;
}

export function normalizeCspOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!ORIGIN_PROTOCOLS.includes(url.protocol) || !CSP_HOST_PATTERN.test(url.host)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function webSocketSources(host: string | null): string[] {
  return host ? [`ws://${host}`, `wss://${host}`] : [];
}

export function buildAppContentSecurityPolicy({ nonce, host, apiUrl, collabUrl, isDev }: AppCspInput): string {
  const api = normalizeCspOrigin(apiUrl);
  const collab = normalizeCspOrigin(collabUrl);
  const apiHttp = api?.startsWith('http') ? [api] : [];

  const directives: Array<[string, string[]]> = [
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(isDev ? ["'unsafe-eval'"] : [])]],
    ['style-src', ["'self'", "'unsafe-inline'", ...apiHttp]],
    ['font-src', ["'self'", ...apiHttp]],
    ['img-src', ["'self'", 'data:', 'blob:', 'https:', 'http:', ...apiHttp]],
    ['media-src', ["'self'", ...apiHttp]],
    [
      'connect-src',
      ["'self'", ...webSocketSources(host), ...apiHttp, ...webSocketSources(api && new URL(api).host), ...webSocketSources(collab && new URL(collab).host)],
    ],
    ['frame-src', ["'self'", 'https:', ...apiHttp]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ];

  return directives.map(([name, sources]) => `${name} ${[...new Set(sources)].join(' ')}`).join('; ');
}

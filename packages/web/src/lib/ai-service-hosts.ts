/**
 * AI services an administrator can allow by host, and the name a host is shown
 * with. Only services whose published client document passes the api's metadata
 * rules (`oauth-cimd/validate.ts`).
 */
export const AI_SERVICE_HOSTS = [
  { service: 'ChatGPT', host: 'chatgpt.com' },
  { service: 'Claude', host: 'claude.ai' },
  { service: 'Muse', host: 'muse.ai' },
] as const;

/** The service name of a host in the table, or null for any other host. */
export function aiServiceName(host: string): string | null {
  return AI_SERVICE_HOSTS.find((entry) => entry.host === host)?.service ?? null;
}

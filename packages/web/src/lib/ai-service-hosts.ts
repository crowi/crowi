/**
 * AI services an administrator can allow by host, and the name a host is shown
 * with. Only services whose published client document passes the api's metadata
 * rules (`oauth-cimd/validate.ts`), and whose host does not serve files its
 * users uploaded.
 */
export const AI_SERVICE_HOSTS = [
  { service: 'ChatGPT', host: 'chatgpt.com' },
  { service: 'Claude', host: 'claude.ai' },
  { service: 'Muse', host: 'muse.ai' },
  { service: 'Perplexity', host: 'www.perplexity.ai' },
  { service: 'Grok', host: 'grok.com' },
  { service: 'Google Antigravity', host: 'antigravity.google' },
] as const;

export type AiServiceHost = (typeof AI_SERVICE_HOSTS)[number]['host'];

/** The service name of a host in the table, or null for any other host. */
export function aiServiceName(host: string): string | null {
  return AI_SERVICE_HOSTS.find((entry) => entry.host === host)?.service ?? null;
}

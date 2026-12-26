import * as m from '@paraglide/messages.js';

/**
 * What a set of OAuth scopes lets a client do, in words an administrator reads
 * without knowing scope names. The umbrella `write` / `read` cover every
 * resource scope, so those are not listed again under them. Scopes no phrase
 * covers are shown by name only when nothing else applies.
 */
export function summarizeOAuthScopes(scopes: readonly string[]): string[] {
  const has = (scope: string) => scopes.includes(scope);
  const phrases: string[] = [];

  if (has('write')) {
    phrases.push(m['admin.ai_integrations.scope_summary_wiki_read_write']());
  } else if (has('read')) {
    phrases.push(m['admin.ai_integrations.scope_summary_wiki_read']());
  } else if (has('pages:read') && has('pages:write')) {
    phrases.push(m['admin.ai_integrations.scope_summary_pages_read_write']());
  } else if (has('pages:read')) {
    phrases.push(m['admin.ai_integrations.scope_summary_pages_read']());
  } else if (has('pages:write')) {
    phrases.push(m['admin.ai_integrations.scope_summary_pages_write']());
  }
  if (has('attachments:write') && !has('write')) {
    phrases.push(m['admin.ai_integrations.scope_summary_attachments_write']());
  }
  if (has('page-access:propose') || has('roles:propose')) {
    phrases.push(m['admin.ai_integrations.scope_summary_propose']());
  }

  return phrases.length > 0 ? phrases : [...scopes];
}

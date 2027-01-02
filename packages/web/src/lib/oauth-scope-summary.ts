import { isExplicitPermissionScope, SCOPES } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

/**
 * What a set of OAuth scopes lets a client do, in words a person reads without
 * knowing scope names. A granted scope that no phrase covers follows by its
 * name, so that the list never shows less than what was granted.
 */
export function summarizeOAuthScopes(scopes: readonly string[]): string[] {
  const granted = new Set(scopes);
  const phrases: string[] = [];
  const uncovered = new Set(scopes);
  const add = (phrase: string, covers: (scope: string) => boolean) => {
    phrases.push(phrase);
    for (const scope of granted) if (covers(scope)) uncovered.delete(scope);
  };
  const isResourceScope = (scope: string) => !isExplicitPermissionScope(scope) && !scope.startsWith('admin:') && (SCOPES as readonly string[]).includes(scope);

  if (granted.has('write')) {
    add(m['admin.ai_integrations.scope_summary_wiki_read_write'](), isResourceScope);
  } else if (granted.has('read')) {
    add(m['admin.ai_integrations.scope_summary_wiki_read'](), (scope) => scope === 'read' || (isResourceScope(scope) && scope.endsWith(':read')));
  }
  if (!granted.has('write') && granted.has('pages:write')) {
    add(m['admin.ai_integrations.scope_summary_pages_read_write'](), (scope) => scope.startsWith('pages:'));
  } else if (uncovered.has('pages:read')) {
    add(m['admin.ai_integrations.scope_summary_pages_read'](), (scope) => scope === 'pages:read');
  }
  if (uncovered.has('attachments:write')) {
    add(m['admin.ai_integrations.scope_summary_attachments_write'](), (scope) => scope.startsWith('attachments:'));
  }
  if (uncovered.has('feeds:write')) {
    add(m['admin.ai_integrations.scope_summary_feeds_read_write'](), (scope) => scope.startsWith('feeds:'));
  } else if (uncovered.has('feeds:read')) {
    add(m['admin.ai_integrations.scope_summary_feeds_read'](), (scope) => scope === 'feeds:read');
  }
  if (uncovered.has('page-access:propose') || uncovered.has('roles:propose')) {
    add(m['admin.ai_integrations.scope_summary_propose'](), (scope) => scope.endsWith(':propose'));
  }
  if (uncovered.has('roles:read')) {
    add(m['admin.ai_integrations.scope_summary_roles_read'](), (scope) => scope === 'roles:read');
  }

  return [...phrases, ...uncovered];
}

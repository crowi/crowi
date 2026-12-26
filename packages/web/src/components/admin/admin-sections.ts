import * as m from '@paraglide/messages.js';

/**
 * Admin section metadata used by the sidebar, breadcrumb, and dynamic
 * `[section]` placeholder pages. The keys are the URL slug (after `/admin/`)
 * and values are getters that return the localised display label so the
 * runtime locale (cookie) drives the rendered text.
 */
export const ADMIN_SECTIONS = {
  app: () => m['admin.nav_app'](),
  'wiki-guidelines': () => m['admin.nav_wiki_guidelines'](),
  artifact: () => m['admin.nav_artifact'](),
  security: () => m['admin.nav_security'](),
  auth: () => m['admin.nav_auth'](),
  'ai-integrations': () => m['admin.nav_ai_integrations'](),
  mail: () => m['admin.nav_mail'](),
  aws: () => m['admin.nav_aws'](),
  storage: () => m['admin.nav_storage'](),
  users: () => m['admin.nav_users'](),
  roles: () => m['admin.nav_roles'](),
  access: () => m['admin.nav_access'](),
  search: () => m['admin.nav_search'](),
  plugins: () => m['admin.nav_plugins'](),
  'search-misses': () => m['admin.nav_search_misses'](),
} as const;

export type AdminSectionKey = keyof typeof ADMIN_SECTIONS;

export function isAdminSectionKey(value: string): value is AdminSectionKey {
  return Object.prototype.hasOwnProperty.call(ADMIN_SECTIONS, value);
}

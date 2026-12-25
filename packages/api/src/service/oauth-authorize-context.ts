/**
 * The decisions behind the authorization context (`/oauth/authorize/context`):
 * which scopes an external client may be offered and then granted, the
 * browser-binding cookie, and how a redirect is shown to the user. Plain values
 * in and out; the handler owns the request and the `Set-Cookie` plumbing.
 */
import crypto from 'node:crypto';

import { EXTERNAL_SCOPE_CHOICES } from '@crowi/api-contract';
import type { OAuthAuthorizationContextDocument } from 'src/models/oauth-authorization-context';

import { negotiateExternalScopes } from './oauth-cimd/negotiate-scopes';
import type { OAuthClientResolution } from './oauth-client-resolver';

export type ScopeChoice = 'read' | 'read_write';

const CHOICE_SCOPES: Record<ScopeChoice, readonly string[]> = EXTERNAL_SCOPE_CHOICES;
const READ_SCOPES = CHOICE_SCOPES.read;
const WRITE_SCOPES = CHOICE_SCOPES.read_write.filter((s) => !READ_SCOPES.includes(s));
/** Changing pages and adding files are granted together, whichever of them was asked for. */
const PAGE_WRITE_SCOPES: readonly string[] = ['pages:write', 'attachments:write'];

const splitScopes = (scope: string): string[] => scope.split(/\s+/).filter((s) => s.length > 0);
const isSameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((s) => set.has(s));
};

/** The choices an external context with these scopes offers. */
export const scopeChoiceOptions = (scopes: readonly string[]): ScopeChoice[] => [
  ...(READ_SCOPES.some((s) => scopes.includes(s)) ? (['read'] as const) : []),
  ...(WRITE_SCOPES.some((s) => scopes.includes(s)) ? (['read_write'] as const) : []),
];

/** The scopes a choice grants within `scopes`. */
const choiceGrant = (choice: ScopeChoice, scopes: readonly string[]): string[] => scopes.filter((s) => CHOICE_SCOPES[choice].includes(s));

/**
 * What an external client's context holds and which choice is preselected
 * (RFC-0022 §8.2), or null when nothing is permitted.
 */
export function planExternalScopeChoice(requested: string | undefined, permitted: readonly string[]): { scopes: string[]; preselect: ScopeChoice } | null {
  if (permitted.length === 0) return null;
  const negotiated = negotiateExternalScopes(requested, permitted);
  const writes = new Set(negotiated.filter((s) => WRITE_SCOPES.includes(s)));
  if (PAGE_WRITE_SCOPES.some((s) => writes.has(s))) for (const s of PAGE_WRITE_SCOPES) writes.add(s);
  // Both choices include reading, so a write-only request must still be able to pick one.
  const scopes = writes.size > 0 ? permitted.filter((s) => READ_SCOPES.includes(s) || writes.has(s)) : negotiated;

  const options = scopeChoiceOptions(scopes);
  if (options.length === 1) return { scopes, preselect: options[0] };
  const asked = splitScopes(requested ?? '');
  // Narrowing emptied the request: start from the smaller grant.
  const nothingAskedIsPermitted = asked.length > 0 && !asked.some((s) => permitted.includes(s));
  return { scopes, preselect: nothingAskedIsPermitted ? 'read' : 'read_write' };
}

/**
 * The scopes an approval grants out of the context, or null when the submitted
 * `scope` is not one the context offers.
 */
export function resolveSelectedScopes(
  context: Pick<OAuthAuthorizationContextDocument, 'scopes' | 'scopePreselect'>,
  client: Pick<OAuthClientResolution, 'source'>,
  scope: string | undefined,
): string[] | null {
  const scopes = [...context.scopes];
  if (client.source === 'seeded') {
    return scope === undefined || isSameSet(splitScopes(scope), scopes) ? scopes : null;
  }
  const choice =
    scope === undefined ? context.scopePreselect : (scopeChoiceOptions(scopes).find((c) => isSameSet(splitScopes(scope), CHOICE_SCOPES[c])) ?? null);
  return choice === null ? null : choiceGrant(choice, scopes);
}

/** Ties a context to the browser that created it. It never authenticates anything. */
export const AUTH_CONTEXT_BINDING_COOKIE = 'crowi.oauthAuthorizeBinding';

export const authorizeBindingCookieOptions = (nodeEnv: string) => ({
  httpOnly: true,
  sameSite: 'Strict' as const,
  secure: nodeEnv === 'production',
  path: '/api/oauth/authorize',
});

const BINDING_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const isBindingValue = (value: string | undefined): value is string => value !== undefined && BINDING_VALUE_PATTERN.test(value);

/**
 * Keep the browser's value when it has a well-formed one, so parallel tabs do
 * not overwrite each other's cookie; `issued` says a `Set-Cookie` is due.
 */
export function readOrIssueBindingValue(cookieValue: string | undefined): { value: string; issued: boolean } {
  if (isBindingValue(cookieValue)) return { value: cookieValue, issued: false };
  return { value: crypto.randomBytes(32).toString('base64url'), issued: true };
}

/** The part of a verified redirect URI shown on the consent screen. */
export function toRedirectTarget(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : url.protocol;
}

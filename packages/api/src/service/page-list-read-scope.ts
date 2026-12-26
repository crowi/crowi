export type PageListLifecycle = 'live' | 'any';
export type PageListAllowedClaim = Readonly<{ pageId: string; policyId: string }>;
export type PageListAuthorizationSets = Readonly<{
  allowedPolicyIds: readonly string[];
  allowedClaims: readonly PageListAllowedClaim[];
}>;
type PageListReadScopeBase = Readonly<{ actorId: string; lifecycle: PageListLifecycle }>;

/**
 * What one authenticated actor may list at read level, as plain values an authorization resolution issued.
 * `denied` is a normal, empty result (an explicit refusal); an authorization that cannot be resolved rejects
 * instead of producing a scope.
 */
export type PageListReadScope = PageListReadScopeBase &
  (
    | Readonly<{ kind: 'legacy'; authority: 'legacy' }>
    | (Readonly<{ kind: 'model'; authority: 'model' }> & PageListAuthorizationSets)
    | Readonly<{ kind: 'denied'; authority: 'legacy' | 'model' }>
  );

/**
 * Scopes of an external client's authorization (RFC-0022 §8.2): what it may not
 * have is dropped rather than refused, and asking for nothing usable means
 * everything permitted. `permitted` is already the policy cap intersected with
 * the client's own set, and orders the result.
 */
export function negotiateExternalScopes<T extends string>(requested: string | undefined, permitted: readonly T[]): T[] {
  const asked = new Set((requested ?? '').split(/\s+/));
  const granted = permitted.filter((scope) => asked.has(scope));
  return granted.length > 0 ? granted : [...permitted];
}

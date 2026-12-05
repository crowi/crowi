import { ISSUABLE_SCOPES, scopeSatisfies } from '@crowi/api-contract';

/**
 * Is `scope` covered by some other scope the user explicitly selected?
 *
 * Besides `scopeSatisfies`, the umbrella `write` is shown as covering the
 * umbrella `read`: `read` grants only `*:read`, all of which `write` grants,
 * and no route requires the bare umbrella. This rule is display-only —
 * `minimalScopes` does not use it, so the sent set never grants less than
 * what the screen shows as checked.
 */
export function isScopeImplied(scope: string, selected: ReadonlySet<string>): boolean {
  return (scope === 'read' && selected.has('write')) || satisfiedByOther(scope, selected);
}

function satisfiedByOther(scope: string, selected: ReadonlySet<string>): boolean {
  for (const s of selected) {
    if (s !== scope && scopeSatisfies(scope, new Set([s]))) return true;
  }
  return false;
}

/**
 * Remove `scope` from the explicit selection, promoting everything it used to
 * cover into the selection so the screen stays checked and the user can then
 * clear the ones they don't want, instead of a cascade of checks vanishing.
 */
export function uncheckScope(scope: string, selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected);
  next.delete(scope);
  const only = new Set([scope]);
  for (const s of ISSUABLE_SCOPES) {
    if (isScopeImplied(s, only)) next.add(s);
  }
  return next;
}

/** The selection minus anything another selected scope already satisfies, in catalog order. */
export function minimalScopes(selected: ReadonlySet<string>): string[] {
  return ISSUABLE_SCOPES.filter((scope) => selected.has(scope) && !satisfiedByOther(scope, selected));
}

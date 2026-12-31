import type Crowi from 'src/crowi';
import { type AuthorizationReadBudget, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, canonicalizeBindings, FOLLOWS_DEFAULT_KEY, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';

/**
 * A "follows the default" policy stores only its owner's `manage`. What it decides is the root's current bindings with
 * the owner's own entry replaced by `manage`, composed at read time and never stored or cached: a stored or cached
 * composition would keep a permission the root has since narrowed.
 */

export const isFollowsDefaultHead = (head: Pick<PolicySnapshotHead, 'headPrincipals'>): boolean => head.headPrincipals.includes(FOLLOWS_DEFAULT_KEY);

/** The owner of a marked head, as lowercase hex, or `null` for any other head (a marked one with a broken key set included). */
export function followsDefaultOwnerOf(head: Pick<PolicySnapshotHead, 'headPrincipals'>): LowercaseObjectIdHex | null {
  if (!isFollowsDefaultHead(head)) return null;
  const users = head.headPrincipals.filter((key) => key.startsWith('user:'));
  return users.length === 1 ? (users[0].slice('user:'.length) as LowercaseObjectIdHex) : null;
}

/** The root's bindings with `ownerHex` bound to `manage` in place of whatever the root says about that user. */
export function composeWithDefault(rootBindings: readonly CanonicalPageAccessBinding[], ownerHex: string): readonly CanonicalPageAccessBinding[] {
  const owner: CanonicalPageAccessBinding = { principalType: 'user', principalId: ownerHex as LowercaseObjectIdHex, level: 'manage' };
  return canonicalizeBindings([...rootBindings.filter((b) => !(b.principalType === 'user' && b.principalId === ownerHex)), owner]).sorted;
}

/** The root head the default is composed from. A missing root leaves a marked policy unreadable. */
export async function readDefaultHead(crowi: Crowi, budget?: AuthorizationReadBudget): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' }, budget);
  if (!root) throw new SnapshotIntegrityError('manifest-missing');
  return root;
}

/** The bindings that decide under a head: its stored ones, or — for a marked head — the current default composed with them. */
export async function readEffectiveBindings(
  crowi: Crowi,
  head: PolicySnapshotHead,
  budget?: AuthorizationReadBudget,
): Promise<readonly CanonicalPageAccessBinding[]> {
  const stored = await readCurrentPolicyGrants(crowi, head, budget);
  return composeStored(crowi, head, stored, budget);
}

/** `readEffectiveBindings` for bindings the caller already read and verified against `head`. */
export async function composeStored(
  crowi: Crowi,
  head: Pick<PolicySnapshotHead, 'headPrincipals'>,
  stored: readonly CanonicalPageAccessBinding[],
  budget?: AuthorizationReadBudget,
): Promise<readonly CanonicalPageAccessBinding[]> {
  if (!isFollowsDefaultHead(head)) return stored;
  const owner = followsDefaultOwnerOf(head);
  if (!owner) throw new SnapshotIntegrityError('principal-mismatch');
  return composeWithDefault(await readCurrentPolicyGrants(crowi, await readDefaultHead(crowi, budget), budget), owner);
}

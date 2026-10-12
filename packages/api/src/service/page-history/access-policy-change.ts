import type { PageAccessInheritedFrom, PageHistoryAccessPolicyChange, PageHistoryAccessPolicySide, PrincipalNames } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessHistorySide } from 'src/models/page-history-event';
import { readPrincipalNames } from 'src/service/page-access/active-roles';
import { readInheritedFrom } from 'src/service/page-access/inherited-from';

/** The `before` / `after` an `access_policy_changed` entry stored. */
export type StoredAccessPolicyChange = { before: PageAccessHistorySide; after: PageAccessHistorySide };

/**
 * Turn the stored `before` / `after` of a window's `access_policy_changed` entries (one per row, `undefined` for a row
 * that recorded none) into what the reader sees: an ancestor by a path the reader may read (never by id), and the
 * names of the principals the window binds, resolved now. `principalNames` is absent when no row recorded a change.
 */
export async function resolveAccessPolicyChanges(
  crowi: Crowi,
  stored: readonly (StoredAccessPolicyChange | undefined)[],
  viewerId: Types.ObjectId,
): Promise<{ changes: (PageHistoryAccessPolicyChange | undefined)[]; principalNames?: PrincipalNames }> {
  const sides = stored.flatMap((change) => (change ? [change.before, change.after] : []));
  if (sides.length === 0) return { changes: stored.map(() => undefined) };

  const ancestorIds = [...new Set(sides.flatMap((side) => (side.source === 'ancestor' ? [side.ancestorPageId] : [])))];
  const [inheritedFroms, names] = await Promise.all([
    Promise.all(ancestorIds.map((id) => readInheritedFrom(crowi, new Types.ObjectId(id), viewerId))),
    readPrincipalNames(
      crowi,
      sides.flatMap((side) => side.bindings),
    ),
  ]);
  const ancestors: Record<string, PageAccessInheritedFrom> = Object.fromEntries(ancestorIds.map((id, index) => [id, inheritedFroms[index]]));
  const inheritedFromOf = (side: PageAccessHistorySide): PageAccessInheritedFrom | null => {
    if (side.source === 'own') return null;
    if (side.source === 'root') return { kind: 'root', path: null };
    return ancestors[side.ancestorPageId];
  };
  const toWire = (side: PageAccessHistorySide): PageHistoryAccessPolicySide => ({ inheritedFrom: inheritedFromOf(side), bindings: side.bindings });

  return {
    changes: stored.map((change) => (change ? { before: toWire(change.before), after: toWire(change.after) } : undefined)),
    ...(names ? { principalNames: names } : {}),
  };
}

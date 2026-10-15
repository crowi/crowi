import type {
  PageAccessInheritedFrom,
  PageHistoryAccessPolicyChange,
  PageHistoryAccessPolicySide,
  PageHistoryAccessPolicyTrigger,
  PrincipalNames,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessHistorySide } from 'src/models/page-history-event';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readPrincipalNames } from 'src/service/page-access/active-roles';
import { loadLivePageEvidence, readInheritedFrom } from 'src/service/page-access/inherited-from';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { authorizePageRead } from 'src/service/page-authorization-read';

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

/**
 * Turn the Page each `follow` entry of a window stored as its cause (one per row, `undefined` for a row that stored
 * none) into what the reader sees: the Page being read itself, or another Page by a path the reader may read now
 * (`path: null` otherwise), never by id. Each distinct Page is read once per window.
 */
export async function resolveAccessPolicyTriggers(
  crowi: Crowi,
  causePageIds: readonly (string | undefined)[],
  input: { pageId: Types.ObjectId; viewerId: Types.ObjectId },
): Promise<(PageHistoryAccessPolicyTrigger | undefined)[]> {
  const self = String(input.pageId);
  const others = [...new Set(causePageIds.filter((id): id is string => id !== undefined && id !== self))];
  const resolved = await Promise.all(others.map((id) => readTriggerPath(crowi, new Types.ObjectId(id), input.viewerId)));
  const paths = new Map(others.map((id, index) => [id, resolved[index]]));
  return causePageIds.map((id) => {
    if (id === undefined) return undefined;
    if (id === self) return { kind: 'self' };
    return { kind: 'page', path: paths.get(id) ?? null };
  });
}

/**
 * The path of the Page that caused a `follow` entry, when the reader may read that Page now; null otherwise. A trashed
 * Page counts as readable to a reader who may read it in the trash, and is named by the path it had before the trash:
 * a Page the trash caused to follow another policy says which Page was trashed.
 */
async function readTriggerPath(crowi: Crowi, pageId: Types.ObjectId, viewerId: Types.ObjectId): Promise<string | null> {
  const page = await loadLivePageEvidence(crowi, pageId);
  if (!page) return null;
  if ((await authorizePageRead(crowi, snapshotOfEvidence(page), viewerId, 'read', { lifecycle: 'any' })) !== 'allow') return null;
  return page.status === STATUS_DELETED ? page.path.replace(/^\/trash(?=\/)/, '') : page.path;
}

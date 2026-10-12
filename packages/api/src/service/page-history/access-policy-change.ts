import type {
  PageAccessHistorySide,
  PageAccessInheritedFrom,
  PageHistoryAccessPolicySide,
  PageHistoryEntry,
  PageHistoryPayloadByKind,
  PageHistoryResponse,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { isValidPageHistoryEventPayload } from 'src/models/page-history-event';
import { readEveryoneRole } from 'src/models/role';
import { readBoundRoleNames, readBoundUserNames } from 'src/service/page-access/active-roles';
import { readInheritedFrom } from 'src/service/page-access/inherited-from';

type AccessPolicyPayload = PageHistoryPayloadByKind['access_policy_changed'];

/**
 * Turn the stored `before` / `after` of each `access_policy_changed` entry into what the reader sees: an ancestor by a
 * path the reader may read (never by id), and the names of the principals the window binds, resolved now. The stored
 * sides never reach the wire inside `payload`; an entry without them (written before they were recorded) passes as is.
 */
export async function resolveAccessPolicyChanges(crowi: Crowi, response: PageHistoryResponse, viewerId: Types.ObjectId): Promise<PageHistoryResponse> {
  const ancestors = new Map<string, Promise<PageAccessInheritedFrom>>();
  const toWire = async (side: PageAccessHistorySide): Promise<PageHistoryAccessPolicySide> => {
    let inheritedFrom: PageAccessInheritedFrom | null = null;
    if (side.source === 'root') inheritedFrom = { kind: 'root', path: null };
    if (side.source === 'ancestor' && side.ancestorPageId) {
      const id = side.ancestorPageId;
      if (!ancestors.has(id)) ancestors.set(id, readInheritedFrom(crowi, new Types.ObjectId(id), viewerId));
      inheritedFrom = (await ancestors.get(id)) ?? null;
    }
    return { inheritedFrom, bindings: side.bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level })) };
  };

  const named: PageAccessHistorySide['bindings'] = [];
  const entries: PageHistoryEntry[] = [];
  for (const entry of response.entries) {
    if (entry.type !== 'page_event' || entry.kind !== 'access_policy_changed') {
      entries.push(entry);
      continue;
    }
    const { before, after, ...rest } = entry.payload as Partial<AccessPolicyPayload>;
    const recorded = before != null && after != null && isValidPageHistoryEventPayload('access_policy_changed', entry.payload);
    if (!recorded) {
      entries.push({ ...entry, payload: rest });
      continue;
    }
    named.push(...before.bindings, ...after.bindings);
    entries.push({ ...entry, payload: rest, accessPolicyChange: { before: await toWire(before), after: await toWire(after) } });
  }
  if (named.length === 0) return { ...response, entries };

  const everyone = await readEveryoneRole(crowi);
  return {
    ...response,
    entries,
    principalNames: {
      everyoneRoleId: everyone ? objectIdHex(everyone._id) : null,
      roleNames: await readBoundRoleNames(crowi, named),
      userNames: await readBoundUserNames(crowi, named),
    },
  };
}

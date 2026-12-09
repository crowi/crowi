import type { CollabAdmissionFacts, CollabAuthorizationPort, CollabProbeResult } from '@crowi/collab';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded } from 'src/models/authorization-model-support';
import { readPageBodyKind } from './body-kind';
import { getPageAuthorizationService, serializeAccessVectorV1 } from 'src/service/page-authorization';
import { checkWsCredential } from 'src/util/ws-credential';

/**
 * The authorization port the collab engine is handed: the full collab probe as a detached DTO, and the light primary
 * read an editable delta is admitted on. Nothing here decides anything new — the probe is the authorization service's
 * own, and the admission read is one projection of the Page.
 *
 * A database failure or an authorization state that kept changing throws a fixed error; only a hidden or unversioned
 * denial is a `denied` answer. Nothing about the Page, the actor or the error leaves through the exception.
 */

/** A probe or admission read that could not be completed. Carries no identifiers and no cause. */
export class CollabAuthorizationUnavailableError extends Error {
  readonly code = 'collab-authorization-unavailable';

  constructor() {
    super('collab authorization unavailable');
    this.name = 'CollabAuthorizationUnavailableError';
  }
}

const isObjectIdHex = (value: string): boolean => /^[0-9a-f]{24}$/.test(value);

/** The collab probe as the token handler and the engine see it. */
export async function probeCollabAccess(crowi: Crowi, pageId: string, userId: string): Promise<CollabProbeResult> {
  if (!isObjectIdHex(pageId) || !isObjectIdHex(userId)) return { kind: 'denied' };
  let probed: Awaited<ReturnType<ReturnType<ReturnType<typeof getPageAuthorizationService>['createCollabAuthorizationProbe']>>>;
  try {
    probed = await getPageAuthorizationService(crowi).createCollabAuthorizationProbe()({ _id: new Types.ObjectId(pageId) }, new Types.ObjectId(userId));
  } catch {
    throw new CollabAuthorizationUnavailableError();
  }
  if (probed.kind !== 'versioned') return { kind: 'denied' };
  // RFC-0020 §1 — the Page hint alone does not decide the kind: an artifact Revision behind a Markdown hint is an
  // artifact Page to collab, and an unresolvable pointer fails closed.
  let contentType = probed.facts.contentType;
  if (contentType !== 'artifact') {
    let pointed: Awaited<ReturnType<typeof readPageBodyKind>>;
    try {
      pointed = await readPageBodyKind(crowi, new Types.ObjectId(pageId));
    } catch {
      throw new CollabAuthorizationUnavailableError();
    }
    if (pointed === null) return { kind: 'denied' };
    if (pointed === 'invalid') throw new CollabAuthorizationUnavailableError();
    if (pointed === 'artifact') contentType = 'artifact';
  }
  return Object.freeze({
    kind: 'versioned',
    decisions: Object.freeze({ read: probed.decisions.read, edit: probed.decisions.edit }),
    av: serializeAccessVectorV1(probed.vector),
    facts: Object.freeze({ ...probed.facts, contentType }),
  });
}

/** The one light primary read of an admission: existence, status, kind and epoch, nothing else. */
export async function readCollabAdmissionFacts(crowi: Crowi, pageId: string): Promise<CollabAdmissionFacts | null> {
  if (!isObjectIdHex(pageId)) return null;
  let row: Record<string, unknown> | null;
  try {
    row = (await guarded('page', () =>
      crowi
        .model('Page')
        .collection.findOne(
          { _id: new Types.ObjectId(pageId) },
          { projection: { _id: 1, status: 1, contentType: 1, collabLifecycleVersion: 1 }, readPreference: 'primary' },
        ),
    )) as Record<string, unknown> | null;
  } catch {
    throw new CollabAuthorizationUnavailableError();
  }
  if (!row) return null;
  const epoch = row.collabLifecycleVersion ?? 0;
  const contentType = row.contentType ?? null;
  const status = row.status ?? null;
  // A row whose epoch, kind or status cannot be understood admits nothing.
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) return null;
  if (contentType !== null && contentType !== 'markdown' && contentType !== 'artifact') return null;
  if (status !== null && typeof status !== 'string') return null;
  return Object.freeze({ epoch, status, contentType: contentType === 'artifact' ? 'artifact' : 'markdown' });
}

export function createCollabAuthorizationAdapter(crowi: Crowi): CollabAuthorizationPort {
  return Object.freeze<CollabAuthorizationPort>({
    probe: (pageId: string, userId: string) => probeCollabAccess(crowi, pageId, userId),
    readCollabAdmissionFacts: (pageId: string) => readCollabAdmissionFacts(crowi, pageId),
    checkCredential: (userId, cred, scope) => checkWsCredential(crowi, userId, cred, scope),
  });
}

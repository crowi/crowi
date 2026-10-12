import type { PageAccessInheritedFrom } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { authorizePageRead } from 'src/service/page-authorization-read';

/** The Page as version evidence, or `null` when it is missing, a redirect stub, or unreadable as authorization input. */
export async function loadLivePageEvidence(crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null> {
  try {
    const page = await loadRawPageVersionEvidence(crowi, pageId);
    return page && page.redirectTo === null ? page : null;
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return null;
    throw err;
  }
}

/**
 * Where a policy is inherited from: the root, or an ancestor anchor whose path is shown only
 * when the actor may read that ancestor now. A missing or unreadable ancestor is `path: null`, and its id never leaves.
 */
export async function readInheritedFrom(crowi: Crowi, anchorPageId: Types.ObjectId | null, actorId: Types.ObjectId): Promise<PageAccessInheritedFrom> {
  if (anchorPageId === null) return { kind: 'root', path: null };
  const ancestor = await loadLivePageEvidence(crowi, anchorPageId);
  if (!ancestor) return { kind: 'page', path: null };
  const decision = await authorizePageRead(crowi, snapshotOfEvidence(ancestor), actorId, 'read');
  return { kind: 'page', path: decision === 'allow' ? ancestor.path : null };
}

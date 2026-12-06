/**
 * Which Revision an artifact request targets. Shared by the mint route and
 * the stream/download route so the two cannot drift: they answer the same
 * question (an explicit revision id, else the Page's current one) and must
 * reject the same way, since one hands out a URL for exactly what the other
 * will serve.
 */

import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { RevisionDocument } from 'src/models/revision';
import { findReachableRevision } from 'src/service/page-access/revision-reachability';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { isValidObjectId } from 'src/util/ts-rest-helpers';

export type ResolveTargetRevisionResult =
  | { ok: true; revision: RevisionDocument }
  | { ok: false; reason: 'invalid-id' }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'pointerless' };

/**
 * Resolve the target under the authorization the caller already holds: `authorized` is the allow (and the very
 * evidence) R-A1 returned for `normalizedPageId`. An explicit id is shape-checked first; no id means the evidence's
 * own pointer. The body is read once, by the reachability query bound to that evidence — a Revision of another
 * Page, a missing one, or a staged one this snapshot does not make canonical are all `not-found`. Nothing here
 * reads the Page again.
 */
export async function resolveTargetRevision(
  crowi: Crowi,
  explicitRevisionId: string | undefined,
  authorized: { decision: 'allow'; evidence: Readonly<PageVersionEvidence> },
  normalizedPageId: string,
): Promise<ResolveTargetRevisionResult> {
  const evidence = authorized.evidence;
  if (evidence.pageId.toHexString() !== normalizedPageId) return { ok: false, reason: 'not-found' };
  let targetId: Types.ObjectId;
  if (explicitRevisionId !== undefined) {
    if (!isValidObjectId(explicitRevisionId)) return { ok: false, reason: 'invalid-id' };
    targetId = new Types.ObjectId(explicitRevisionId);
  } else {
    if (evidence.revision === null) return { ok: false, reason: 'pointerless' };
    targetId = evidence.revision;
  }
  const revision = await findReachableRevision(crowi, targetId, evidence);
  return revision ? { ok: true, revision } : { ok: false, reason: 'not-found' };
}

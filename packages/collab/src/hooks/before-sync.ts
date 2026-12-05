import type { beforeSyncPayload } from '@hocuspocus/server';
import Debug from 'debug';
import type * as Y from 'yjs';
import { type CollabAuthorizationRechecker, CollabNotAuthorizedError } from '../authorization';
import type { DocEpochStore } from '../doc-epoch';
import type { CollabAuthorizationPort } from '../models';
import { DELETED_STATUS } from '../page-status';
import type { CollabContext } from '../types';

const debug = Debug('crowi:collab:admission');

/** y-protocols sync message types: step 1 only asks for state, steps 2 and update carry document changes. */
const SYNC_STEP_1 = 0;

export interface BeforeSyncDeps {
  authorization: Pick<CollabAuthorizationPort, 'readCollabAdmissionFacts'>;
  rechecker: Pick<CollabAuthorizationRechecker, 'bindConnection' | 'closeAccess'>;
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
}

type BeforeSyncInput = Pick<beforeSyncPayload, 'type' | 'documentName'> & {
  context: CollabContext;
  document: Y.Doc;
  connection: Parameters<CollabAuthorizationRechecker['bindConnection']>[0];
};

/**
 * The one admission point of a client-origin sync message, before Hocuspocus applies it.
 *
 * Every sync message — a read-only state request included — must come from a registered, open connection of this
 * document whose own materialisation epoch is the connection's. A readonly connection's changes go on to
 * Hocuspocus's own readonly branch. An editable change additionally reads the primary Page once (existence, not
 * deleted, not an artifact, `collabLifecycleVersion` equal to the connection's and the document's), then looks at the
 * connection again: still open, still editable, still allowed to read and edit, on the same document. That last look is
 * the decision. A transition still pending does not drop the change, and a full vector is never compared here.
 *
 * A refusal closes the real socket before throwing, so nothing queued behind the refused message is admitted either.
 * Nothing admitted here is re-judged later: a decision that changes afterwards never retracts an applied change.
 */
export function createBeforeSync(deps: BeforeSyncDeps) {
  return async (payload: BeforeSyncInput): Promise<void> => {
    const { context, document, connection } = payload;
    const access = deps.rechecker.bindConnection(connection, context);
    const current = access.current();
    if (!current.open) throw new CollabNotAuthorizedError();
    if (payload.documentName !== context.pageId) {
      deps.rechecker.closeAccess(context.connectionId, 'page-access-revoked');
      throw new CollabNotAuthorizedError();
    }
    const documentEpoch = deps.docEpochs.documentEpoch(document);
    if (documentEpoch !== current.epoch) {
      deps.rechecker.closeAccess(context.connectionId, 'page-lifecycle-changed');
      throw new CollabNotAuthorizedError();
    }
    if (payload.type === SYNC_STEP_1 || current.readonly) return;

    let facts: Awaited<ReturnType<CollabAuthorizationPort['readCollabAdmissionFacts']>>;
    try {
      facts = await deps.authorization.readCollabAdmissionFacts(context.pageId);
    } catch {
      debug('admission read failed for page %s: closing %s', context.pageId, context.connectionId);
      deps.rechecker.closeAccess(context.connectionId, 'collab-unavailable');
      throw new CollabNotAuthorizedError();
    }
    if (!facts || facts.status === DELETED_STATUS || facts.contentType === 'artifact') {
      deps.rechecker.closeAccess(context.connectionId, 'page-access-revoked');
      throw new CollabNotAuthorizedError();
    }
    if (facts.epoch !== current.epoch || facts.epoch !== documentEpoch) {
      deps.rechecker.closeAccess(context.connectionId, 'page-lifecycle-changed');
      throw new CollabNotAuthorizedError();
    }

    const decided = access.current();
    const admitted =
      decided.open &&
      !decided.readonly &&
      decided.lastDecided.read === 'allow' &&
      decided.lastDecided.edit === 'allow' &&
      decided.document === document &&
      decided.epoch === documentEpoch;
    if (!admitted) {
      if (decided.open) deps.rechecker.closeAccess(context.connectionId, 'page-access-revoked');
      throw new CollabNotAuthorizedError();
    }
  };
}

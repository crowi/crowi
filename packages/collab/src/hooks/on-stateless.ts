import type { onStatelessPayload } from '@hocuspocus/server';
import Debug from 'debug';
import { CollabSaveMessageSchema, type CollabSaveError as CollabSaveErrorPayload } from '@crowi/api-contract';
import type { SaveFlow } from '../save-flow';
import { CollabSaveError } from '../save-flow';
import type * as Y from 'yjs';
import { type CollabAuthorizationRechecker, type CollabBindableConnection, CollabNotAuthorizedError } from '../authorization';
import type { CollabContext } from '../types';

const debug = Debug('crowi:collab:stateless');

export interface OnStatelessDeps {
  saveFlow: Pick<SaveFlow, 'executeSave'>;
  rechecker: Pick<CollabAuthorizationRechecker, 'bindConnection'>;
}

const readonlyRefusal: CollabSaveErrorPayload = { kind: 'crowi:save-error', code: 'READONLY', message: 'connection is readonly' };

/**
 * Hocuspocus's `onStateless` hook carries the client's `crowi:save`. Anything that is not JSON or not a save is left
 * for other consumers of the channel. A readonly connection's save is refused before the save flow. A save runs on the
 * connection's own registry entry (bound here, with no await before the save takes its snapshot) and always answers on
 * the same connection — `crowi:save-ok` with the revision id, or `crowi:save-error` with a fixed code and message. The
 * hook never throws: a thrown error would close the connection and lose the user's unsaved edits.
 */
export function createOnStateless(deps: OnStatelessDeps) {
  return async (data: onStatelessPayload): Promise<void> => {
    const { connection, documentName, document, payload } = data;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      debug('skip: payload is not JSON');
      return;
    }
    const message = CollabSaveMessageSchema.safeParse(parsed);
    if (!message.success) {
      debug('skip: payload does not match crowi:save schema');
      return;
    }

    if (connection.readOnly) {
      // Answered, never thrown: a throw from this hook closes nothing and only leaves an unhandled rejection.
      connection.sendStateless(JSON.stringify(readonlyRefusal));
      return;
    }

    const context = (connection as unknown as { context: CollabContext }).context;
    try {
      const access = deps.rechecker.bindConnection(connection as unknown as CollabBindableConnection, context);
      const result = await deps.saveFlow.executeSave({
        pageId: documentName,
        userId: context.userId,
        access,
        document: document as unknown as Y.Doc,
        message: message.data.message,
      });
      connection.sendStateless(JSON.stringify({ kind: 'crowi:save-ok', revisionId: result.revisionId }));
      debug('save ok for page %s — revision=%s', documentName, result.revisionId);
    } catch (err) {
      const errPayload: CollabSaveErrorPayload =
        err instanceof CollabSaveError
          ? { kind: 'crowi:save-error', code: err.code, message: err.message }
          : err instanceof CollabNotAuthorizedError
            ? readonlyRefusal
            : { kind: 'crowi:save-error', code: 'DB_ERROR', message: 'the save could not be completed' };
      connection.sendStateless(JSON.stringify(errPayload));
      console.warn(`[crowi:collab] save failed for page ${documentName}: ${errPayload.code}`);
    }
  };
}

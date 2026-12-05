import type { onDisconnectPayload } from '@hocuspocus/server';
import Debug from 'debug';
import type { CollabAuthorizationRechecker } from '../authorization';
import type { CollabContext } from '../types';

const debug = Debug('crowi:collab:disconnect');

export interface OnDisconnectDeps {
  rechecker: Pick<CollabAuthorizationRechecker, 'disposeAccess'>;
}

/**
 * Build the Hocuspocus `onDisconnect` hook. Hocuspocus calls it only after the connection's queued messages were
 * processed (`waitForPendingMessages`), so everything the client sent before closing has been admitted, applied and
 * journalled by now. This is where a connection's registry entry goes away and its editor slot is released — once,
 * whichever path reaches the release first. The last close's checkpoint is Hocuspocus's own debounced store.
 */
export function createOnDisconnect(deps: OnDisconnectDeps) {
  return async (data: onDisconnectPayload<CollabContext>): Promise<void> => {
    const context = data.context;
    if (!context?.connectionId) {
      debug('skip: no authenticated context for socket %s', data.socketId);
      return;
    }
    await deps.rechecker.disposeAccess(context.connectionId);
    debug('disposed connection %s (page=%s)', context.connectionId, context.pageId);
  };
}

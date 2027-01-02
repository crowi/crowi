import type { CollabLiveActor, CollabLiveRead } from '@crowi/api-contract';
import Debug from 'debug';
import type { CollabContext } from './types';

const debug = Debug('crowi:collab:live-read');

/** A connection of a live document, as far as telling its user about a read needs it. */
export type LiveReadConnection = Readonly<{ context: Pick<CollabContext, 'userId'> | null | undefined; sendStateless(payload: string): void }>;

export type LiveReadNotifyInput = Readonly<{ pageId: string; actor: CollabLiveActor }>;

export interface LiveReadNotifier {
  /** Tell the reader's own connections to the page's live document in this process that their tool read it. Never throws. */
  notifyLiveRead(input: LiveReadNotifyInput): void;
}

export interface CreateLiveReadNotifierOptions {
  getConnections(pageId: string): readonly LiveReadConnection[] | undefined;
}

/**
 * Who read a page is nobody else's business, so the notice goes to the reader's connections only, one by one.
 * `broadcastStateless` is not used: with the Redis extension it publishes to every replica before any filter applies.
 */
export function createLiveReadNotifier(opts: CreateLiveReadNotifierOptions): LiveReadNotifier {
  return {
    notifyLiveRead({ pageId, actor }) {
      try {
        const connections = opts.getConnections(pageId);
        if (!connections || connections.length === 0) return;
        const message: CollabLiveRead = { kind: 'crowi:live-read', actor };
        const payload = JSON.stringify(message);
        for (const connection of connections) {
          if (connection.context?.userId !== actor.user.id) continue;
          try {
            connection.sendStateless(payload);
          } catch (err) {
            debug('live read notice to one connection failed: %s', err instanceof Error ? err.message : String(err));
          }
        }
      } catch (err) {
        debug('live read notice failed for page %s: %s', pageId, err instanceof Error ? err.message : String(err));
      }
    },
  };
}

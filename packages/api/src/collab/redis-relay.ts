import type {
  afterLoadDocumentPayload,
  beforeBroadcastStatelessPayload,
  Document,
  Extension,
  onChangePayload,
  RedisTransactionOrigin,
} from '@hocuspocus/server';

/** The part of an ioredis client the relay uses. */
export interface RelayRedisClient {
  publish(channel: string, message: Buffer): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  disconnect(): void;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'ready', listener: () => void): unknown;
  on(event: 'messageBuffer', listener: (channel: Buffer, message: Buffer) => void): unknown;
}

export interface RedisRelayOptions {
  pub: RelayRedisClient;
  sub: RelayRedisClient;
  prefix: string;
  /** Names this start of this process, so it can tell its own messages from the other replicas'. Never shared by two. */
  identifier: string;
  /** The generation (`collabLifecycleVersion`) a document was loaded at; a document without one is not relayed. */
  documentEpoch: (document: Document) => number | undefined;
}

export type RedisRelay = Extension & { readonly pub: RelayRedisClient; readonly sub: RelayRedisClient };

/** How long a document stays after its last close, so the other replicas can still ask for its last edits. */
const UNLOAD_DELAY_MS = 1000;

/** How long the load of a document waits to be subscribed, so that an edit another replica has not stored is there at once. */
const SUBSCRIBE_WAIT_MS = 1000;

const REDIS_ORIGIN: RedisTransactionOrigin = { source: 'redis' };

const isRedisOrigin = (origin: unknown): boolean => (origin as { source?: unknown } | null | undefined)?.source === 'redis';

/**
 * The relay of live documents (edits, awareness, stateless broadcasts) between the api replicas.
 *
 * A page's body can be replaced while replicas have it open. Each then holds a document of its own generation for a
 * while, and one process can hold several: the old one is detached and drains while the next connection loads the new
 * one. Two generations must never exchange anything, or Yjs merges the old body into the new one. So the channel
 * carries the generation, and everything here is keyed by the document object, never looked up by page: a message goes
 * out on the channel of the document it is about, and comes in to the documents that joined that very channel.
 *
 * This is why `@hocuspocus/extension-redis` is not used. It finds documents by name, inside private code that differs
 * between the 4.x versions an installation may resolve. The relay keeps its exchange (a state vector per change, which
 * the others answer with what is missing) and uses only what `@hocuspocus/server` exports.
 *
 * It takes no part in storing. Replicas store independently: a checkpoint merges the stored one and commits by
 * compare-and-set (`createCompactor`).
 */
export function createRedisRelay(options: RedisRelayOptions): RedisRelay {
  const { pub, sub, prefix, identifier, documentEpoch } = options;
  // Loaded here because Jest's CJS runtime cannot load the package (its `crossws` adapter is ESM-only).
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
  const { IncomingMessage, MessageReceiver, OutgoingMessage } = require('@hocuspocus/server') as typeof import('@hocuspocus/server');

  // A document without a generation means an engine that does not share its record of them: a `@crowi/collab` older
  // than this module, which would otherwise leave the replicas apart without a word.
  let warnedUnknown = false;
  const warnUnknownGeneration = (): void => {
    if (warnedUnknown) return;
    warnedUnknown = true;
    console.warn('[crowi:collab] edits are not relayed between servers: the installed @crowi/collab does not say which generation a document is');
  };

  /** Documents a message from Redis is being applied to right now. */
  const receiving = new Set<Document>();

  const channelOf = new Map<Document, string>();
  const documentsOn = new Map<string, Set<Document>>();

  // Hocuspocus starts most hooks without awaiting them, so a rejection that leaves this module ends the api process as
  // an unhandled one. One line per outage: every edit and every reconnect attempt ends up here.
  const reportFailuresOf = (client: RelayRedisClient) => {
    let warned = false;
    const failed = (err: unknown): void => {
      if (warned) return;
      warned = true;
      console.warn(
        `[crowi:collab] Redis is unavailable (${err instanceof Error ? err.name : 'unknown error'}); edits are not relayed between servers until it returns`,
      );
    };
    client.on('error', failed);
    client.on('ready', () => {
      warned = false;
    });
    return failed;
  };
  const publishFailed = reportFailuresOf(pub);
  const subscribeFailed = reportFailuresOf(sub);

  const sender = Buffer.from(identifier, 'utf8');
  const senderPrefix = Buffer.concat([Buffer.from([sender.length]), sender]);

  // Never waited for: the journal append follows in the same hook chain, and would stand still while Redis is away.
  const publish = (channel: string, message: Uint8Array): void => {
    pub.publish(channel, Buffer.concat([senderPrefix, message])).catch(publishFailed);
  };

  const askForState = (document: Document, channel: string): void => {
    publish(channel, new OutgoingMessage(document.name).createSyncMessage().writeFirstSyncStepFor(document).toUint8Array());
  };

  const subscribeAndAsk = async (document: Document, channel: string): Promise<void> => {
    await sub.subscribe(channel);
    if (channelOf.get(document) !== channel) return;
    askForState(document, channel);
    publish(channel, new OutgoingMessage(document.name).writeQueryAwareness().toUint8Array());
  };

  // Commands on one connection run in order, so a document that joins a channel right after the last one left it ends
  // up subscribed.
  const leave = (document: Document): void => {
    const channel = channelOf.get(document);
    if (channel === undefined) return;
    channelOf.delete(document);
    const others = documentsOn.get(channel);
    others?.delete(document);
    if (others && others.size > 0) return;
    documentsOn.delete(channel);
    sub.unsubscribe(channel).catch(subscribeFailed);
  };

  /**
   * Relay the awareness of the people connected to this process, and only theirs. What another replica told is not sent
   * back, and someone else's state that times out here, where renewals may have been lost, is not taken away from them.
   *
   * This listens to the document itself because the engine's `onAwarenessUpdate` hook runs later, and only from 4.11 on
   * does the origin it reports tell that a change came from Redis.
   */
  const relayAwareness = (document: Document, channel: string): void => {
    const connectedHere = new Set<number>();
    document.awareness.on('update', ({ added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>, origin: unknown) => {
      const present = added.concat(updated);
      if (receiving.has(document) || isRedisOrigin(origin)) {
        // A newer state from elsewhere: that person is connected to the other replica now.
        for (const client of present.concat(removed)) connectedHere.delete(client);
        return;
      }
      for (const client of present) connectedHere.add(client);
      const gone = removed.filter((client) => connectedHere.delete(client));
      const clients = present.concat(gone);
      if (clients.length === 0 || channelOf.get(document) !== channel) return;
      publish(channel, new OutgoingMessage(document.name).createAwarenessUpdateMessage(document.awareness, clients).toUint8Array());
    });
  };

  const join = async (document: Document): Promise<void> => {
    const epoch = documentEpoch(document);
    if (epoch === undefined) {
      warnUnknownGeneration();
      return;
    }
    const channel = `${prefix}:${document.name}:${epoch}`;
    channelOf.set(document, channel);
    documentsOn.set(channel, (documentsOn.get(channel) ?? new Set()).add(document));
    // Not `afterUnloadDocument`: that hook names a page, and a detached document is destroyed without it.
    document.on('destroy', () => leave(document));
    relayAwareness(document, channel);
    // Not for longer than this: while Redis is away the subscribe is queued, and the page would open empty until it is
    // given up. The document already has its content, and the next `ready` joins it to the others.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SUBSCRIBE_WAIT_MS);
    });
    await Promise.race([subscribeAndAsk(document, channel).catch(subscribeFailed), limit]);
    clearTimeout(timer);
  };

  const receive = async (document: Document, channel: string, body: Buffer): Promise<void> => {
    const message = new IncomingMessage(body);
    message.writeVarString(message.readVarString());
    const receiver = new MessageReceiver(message, REDIS_ORIGIN);
    // Awareness is applied before `apply` first yields, or, behind a hook in 4.11, with the Redis origin.
    let done: Promise<unknown>;
    receiving.add(document);
    try {
      done = receiver.apply(document, undefined, (reply) => publish(channel, reply));
    } finally {
      receiving.delete(document);
    }
    await done;
  };

  sub.on('messageBuffer', (channelBytes, data) => {
    const channel = channelBytes.toString('utf8');
    const bodyAt = 1 + data[0];
    if (data.toString('utf8', 1, bodyAt) === identifier) return;
    for (const document of documentsOn.get(channel) ?? []) {
      receive(document, channel, data.subarray(bodyAt)).catch((err: unknown) => {
        console.warn(`[crowi:collab] a relayed message could not be applied (${err instanceof Error ? err.name : 'unknown error'})`);
      });
    }
  });

  // Messages sent during an outage are lost, and nothing sends them again until someone types. Subscribing again and
  // asking for state, as a load does, exchanges what either side missed.
  for (const client of [pub, sub]) {
    client.on('ready', () => {
      // A rejection means the connection dropped again; the next `ready` comes back here.
      for (const [document, channel] of channelOf) subscribeAndAsk(document, channel).catch(() => undefined);
    });
  }

  return {
    pub,
    sub,
    // Ahead of the engine's own hooks: an edit is on its way to the other replicas before it is journalled.
    priority: 1000,
    async afterLoadDocument({ document }: afterLoadDocumentPayload) {
      await join(document);
    },
    async onChange({ document, transactionOrigin }: onChangePayload) {
      const channel = channelOf.get(document);
      if (channel !== undefined && !isRedisOrigin(transactionOrigin)) askForState(document, channel);
    },
    async beforeBroadcastStateless({ document, payload }: beforeBroadcastStatelessPayload) {
      const channel = channelOf.get(document);
      if (channel !== undefined) publish(channel, new OutgoingMessage(document.name).writeBroadcastStateless(payload).toUint8Array());
    },
    async beforeUnloadDocument() {
      await new Promise((resolve) => setTimeout(resolve, UNLOAD_DELAY_MS));
    },
    async onDestroy() {
      pub.disconnect();
      sub.disconnect();
    },
  };
}

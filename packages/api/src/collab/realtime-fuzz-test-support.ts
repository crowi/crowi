/**
 * What `realtime-test-harness.ts` adds for the randomized collaboration test (`src/test/collab-fuzz/`): page writes through
 * the api's own routes, and a view of everything one process still holds or still owes for a page.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { HttpBindings } from '@hono/node-server';
import type { CollabEngine, CollabPersistencePort } from '@crowi/collab';
import type { Document } from '@hocuspocus/server';
import type Crowi from 'src/crowi';
import { buildHonoApp } from 'src/hono';
import { dispatchToHonoApp } from 'src/hono/path-rewrite';
import { createJwtUtil } from 'src/util/jwt';
import { createWsTokenUtil } from 'src/util/ws-token';
import type { AttachedCollab } from './attach';
import { createCollabAuthorizationAdapter } from './authorization';
import type { createCollabPersistenceAdapter } from './persistence';

/** One page in one process, as `fuzz.state` answers it. */
export interface FuzzPageState {
  /** The registered document, if any: its text, its generation and how many connections it has. */
  text: string | null;
  epoch: number | null;
  connections: number;
  /** Documents loaded for the page and not destroyed yet, the registered one included. */
  liveDocuments: number;
  /** A store of the page is scheduled or running. */
  storing: boolean;
  /** Journal appends still on their way, and those that were refused since the process started. */
  appending: number;
  appendsRefused: number;
  /** A checkpoint was begun and has neither landed nor been told that its generation is gone. */
  checkpointOpen: boolean;
  /** Checkpoint attempts so far, those since one last landed, and how long ago the latest began, in ms. */
  checkpoints: number;
  checkpointsInVain: number;
  checkpointAge: number | null;
  /** Calls to the database port, for any page, that have been running for over a second. */
  stuck: string[];
  /** Connections to the database that broke since the process started. */
  databaseDrops: number;
}

interface PageWork {
  appending: number;
  appendsRefused: number;
  open: Set<number>;
  begun: number;
  inVain: number;
  lastBegan: number | null;
}

export interface FuzzSupport {
  /** Wraps the port the engine gets, outside the fault points: a refused call counts as refused. */
  observe(port: CollabPersistencePort): CollabPersistencePort;
  ops(
    engine: CollabEngine,
    instances: Map<string, Array<{ document: Document }>>,
    epochOf: (document: Document) => number | undefined,
    persistence: Pick<ReturnType<typeof createCollabPersistenceAdapter>, 'committedPage'>,
  ): FuzzOps;
}

type FuzzOps = Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown>;

export function createFuzzSupport(crowi: Crowi): FuzzSupport {
  const pages = new Map<string, PageWork>();
  const workOf = (pageId: string): PageWork => {
    let work = pages.get(pageId);
    if (!work) {
      work = { appending: 0, appendsRefused: 0, open: new Set(), begun: 0, inVain: 0, lastBegan: null };
      pages.set(pageId, work);
    }
    return work;
  };
  const running = new Set<{ name: string; since: number }>();
  let databaseDrops = 0;
  const client = crowi.getMongo().connection.getClient();
  client.on('connectionClosed', (event) => {
    if (event.reason === 'error') databaseDrops += 1;
  });
  const checkpoints = new WeakMap<object, { work: PageWork; epoch: number }>();

  return {
    observe(inner) {
      const port = Object.fromEntries(
        Object.entries(inner).map(([name, fn]) => [
          name,
          (...args: unknown[]) => {
            const result: unknown = (fn as (...args: unknown[]) => unknown)(...args);
            if (!(result instanceof Promise)) return result;
            const call = { name, since: Date.now() };
            running.add(call);
            return result.finally(() => running.delete(call));
          },
        ]),
      ) as unknown as CollabPersistencePort;
      return {
        ...port,
        async appendJournal(row) {
          const work = workOf(row.pageId);
          work.appending += 1;
          try {
            return await port.appendJournal(row);
          } catch (err) {
            work.appendsRefused += 1;
            throw err;
          } finally {
            work.appending -= 1;
          }
        },
        async beginCheckpoint(pageId, epoch) {
          const work = workOf(pageId);
          work.open.add(epoch);
          work.begun += 1;
          work.inVain += 1;
          work.lastBegan = Date.now();
          const begun = await port.beginCheckpoint(pageId, epoch);
          if (begun.kind === 'gone') work.open.delete(epoch);
          if (begun.kind === 'ok') checkpoints.set(begun.attempt, { work, epoch });
          return begun;
        },
        async commitCheckpoint(attempt, bytes) {
          const committed = await port.commitCheckpoint(attempt, bytes);
          const checkpoint = checkpoints.get(attempt);
          if (checkpoint && committed.kind === 'accepted') {
            checkpoint.work.open.delete(checkpoint.epoch);
            checkpoint.work.inVain = 0;
          }
          return committed;
        },
      };
    },

    ops(engine, instances, epochOf, persistence) {
      const { hocuspocus, invalidator } = engine;
      // The parent is gone, by a crash or a SIGKILL: nobody is left to stop this process.
      process.stdin.once('end', () => process.exit(1));
      // Set while a request runs that has to replace the body, as one does on a replica where nobody has the page open.
      const replacing = new AsyncLocalStorage<true>();
      // What the api's own writes reach the live documents of their own process through.
      crowi.collabAttachment = {
        writeLive: async (input) => {
          if (replacing.getStore()) return { kind: 'not-live' };
          const result = await engine.writeLive(input);
          if (result.kind === 'saved') return { ...result, page: await persistence.committedPage(result.committed) };
          return result.kind === 'conflict' ? result : { kind: result.kind };
        },
        notifyLiveRead: (input) => engine.notifyLiveRead(input),
        invalidatePages: (pageIds, reason) => invalidator.invalidatePages(pageIds, reason),
        recheckConnections: (target) => engine.recheckConnections(target),
        shutdown: async () => undefined,
      } as AttachedCollab;
      const authorization = createCollabAuthorizationAdapter(crowi);
      const tokens = createWsTokenUtil();
      let app: ReturnType<typeof buildHonoApp> | null = null;

      return {
        // The process that runs the engine: the one the parent spawned is tsx, which a SIGKILL would take alone.
        'fuzz.pid': () => process.pid,

        async 'fuzz.mint'(args) {
          const pageId = String(args.pageId);
          const userId = String(args.userId);
          const probe = await authorization.probe(pageId, userId);
          if (probe.kind !== 'versioned' || probe.decisions.edit !== 'allow') return null;
          const user = await crowi.model('User').findById(userId);
          const cred = { kind: 'web' as const, authVersion: user?.authVersion ?? 0 };
          const { epoch } = probe.facts;
          return { epoch, token: tokens.signWsToken({ userId, pageId, readonly: Boolean(args.readonly), epoch, av: probe.av, cred }).token };
        },

        async 'fuzz.request'(args) {
          app ??= buildHonoApp(crowi);
          const user = await crowi.model('User').findById(String(args.userId));
          const request = new Request(`http://localhost/api${String(args.path)}`, {
            method: String(args.method),
            headers: {
              authorization: `Bearer ${createJwtUtil(crowi).generateTokens(user).accessToken}`,
              'content-type': 'application/json',
              ...(args.key ? { 'idempotency-key': String(args.key) } : {}),
            },
            body: JSON.stringify(args.body),
          });
          const env = { incoming: { socket: { remoteAddress: '127.0.0.1', remotePort: 1, remoteFamily: 'IPv4' } }, outgoing: {} } as unknown as HttpBindings;
          const honoApp = app;
          const send = () => dispatchToHonoApp(honoApp, request, env);
          const response = await (args.replaces ? replacing.run(true, send) : send());
          return { status: response.status, body: await response.text() };
        },

        'fuzz.state'(args): FuzzPageState {
          const pageId = String(args.pageId);
          const document = hocuspocus.documents.get(pageId);
          const work = workOf(pageId);
          const debounceId = `onStoreDocument-${pageId}`;
          const live = (instances.get(pageId) ?? []).filter((one) => !one.document.isDestroyed);
          return {
            text: document ? document.getText('content').toString() : null,
            epoch: document ? (epochOf(document) ?? null) : null,
            connections: document?.getConnectionsCount() ?? 0,
            liveDocuments: live.length,
            storing:
              hocuspocus.debouncer.isDebounced(debounceId) ||
              hocuspocus.debouncer.isCurrentlyExecuting(debounceId) ||
              live.some((one) => one.document.saveMutex.isLocked()),
            appending: work.appending,
            appendsRefused: work.appendsRefused,
            checkpointOpen: work.open.size > 0,
            checkpoints: work.begun,
            checkpointsInVain: work.inVain,
            checkpointAge: work.lastBegan === null ? null : Date.now() - work.lastBegan,
            stuck: [...running].filter((call) => Date.now() - call.since > 1000).map((call) => `${call.name} for ${Date.now() - call.since} ms`),
            databaseDrops,
          };
        },

        // A long run opens thousands of pages; the harness keeps every document it ever loaded.
        'fuzz.forget'(args) {
          instances.delete(String(args.pageId));
          pages.delete(String(args.pageId));
          return null;
        },

        'fuzz.drain': () => crowi.drainSideEffects().then(() => null),
      };
    },
  };
}

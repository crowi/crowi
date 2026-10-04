import { type ConnectionConfiguration, type Document, Hocuspocus } from '@hocuspocus/server';
import type * as Y from 'yjs';
import { type CollabAuthorizationRechecker, CollabNotAuthorizedError } from './authorization';
import type { DocEpochStore } from './doc-epoch';
import type { CollabAuthorizationPort } from './models';
import type { CollabContext } from './types';

export interface AuthorizedHocuspocusDeps {
  authorization: Pick<CollabAuthorizationPort, 'probe'>;
  rechecker: CollabAuthorizationRechecker;
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
}

/**
 * The Hocuspocus engine with one more check where a connection meets its document: before a document is created or
 * an existing live one is reused, the connection's registry entry must still be open and a fresh read decision must
 * not have lost it (an uncertain answer keeps the last definite one); the document handed back must carry the
 * connection's own epoch. A load that fails anywhere — `onLoadDocument`, `afterLoadDocument`, the Redis extension —
 * disposes the connection's entry (and its editor slot) before the failure propagates.
 */
export class AuthorizedHocuspocus extends Hocuspocus<CollabContext> {
  private readonly authorizationDeps: AuthorizedHocuspocusDeps;

  constructor(configuration: ConstructorParameters<typeof Hocuspocus<CollabContext>>[0], deps: AuthorizedHocuspocusDeps) {
    super(configuration);
    this.authorizationDeps = deps;
  }

  public override async createDocument(
    documentName: string,
    request: Request,
    socketId: string,
    connection: ConnectionConfiguration,
    context?: CollabContext,
  ): Promise<Document> {
    const { rechecker, authorization, docEpochs } = this.authorizationDeps;
    if (!context?.connectionId) throw new CollabNotAuthorizedError();
    const access = rechecker.accessFor(context);
    if (!access.current().open || context.pageId !== documentName) throw new CollabNotAuthorizedError();

    try {
      rechecker.recordDecisions(access.connectionId, await authorization.probe(context.pageId, context.userId));
    } catch {
      // An unreadable decision keeps the last definite one.
    }
    const before = access.current();
    if (!before.open || before.lastDecided.read !== 'allow') {
      await rechecker.disposeAccess(access.connectionId);
      throw new CollabNotAuthorizedError();
    }

    let document: Document;
    try {
      document = await super.createDocument(documentName, request, socketId, connection, context);
    } catch (err) {
      await rechecker.disposeAccess(access.connectionId);
      throw err;
    }
    const sameGeneration = docEpochs.documentEpoch(document as unknown as Y.Doc) === before.epoch;
    if (!sameGeneration || !access.current().open) {
      if (!sameGeneration) rechecker.closeAccess(access.connectionId, 'page-lifecycle-changed');
      await rechecker.disposeAccess(access.connectionId);
      // A document this refusal loaded has no connection to unload it later.
      if (document.getConnectionsCount() === 0) void this.unloadDocument(document);
      throw new CollabNotAuthorizedError();
    }
    return document;
  }
}

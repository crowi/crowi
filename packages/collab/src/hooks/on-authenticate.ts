import { equalSerializedAccessVector, equalWsCredentialRef } from '@crowi/api-contract';
import type { onAuthenticatePayload } from '@hocuspocus/server';
import Debug from 'debug';
import { type CollabAuthorizationRechecker, CollabNotAuthorizedError } from '../authorization';
import type { CollabAuthorizationPort } from '../models';
import { DELETED_STATUS, DRAFT_STATUS } from '../page-status';
import type { CollabContext, CollabWsTokenUtil } from '../types';

/**
 * Default no-op cap peek. The api process injects a Redis-backed peek
 * via `attachCollabServer`'s deps; tests that don't care about cap
 * leave the default — `readonly: false` so connections flow.
 */
const defaultCheckEditorCap = async (_pageId: string): Promise<{ readonly: boolean }> => ({ readonly: false });

const debug = Debug('crowi:collab:auth');

/**
 * Promote the two diagnostics that explain a "WebSocket closed before the connection was established" report (token
 * verify failure, cap-driven readonly) to a sampled `console.warn`, so a replay flood or a full page never floods the
 * logs while an operator still sees the signal.
 */
const WARN_SAMPLE_RATE = 20;
let warnSampleCounter = 0;
function sampledWarn(message: string): void {
  warnSampleCounter += 1;
  if (warnSampleCounter % WARN_SAMPLE_RATE === 1) {
    console.warn(`[crowi:collab] ${message} (sampled 1/${WARN_SAMPLE_RATE})`);
  }
}

export interface OnAuthenticateDeps {
  wsTokenUtil: CollabWsTokenUtil;
  authorization: CollabAuthorizationPort;
  rechecker: CollabAuthorizationRechecker;
  /** The api-side cap peek; OR'd with the token's readonly bit. */
  checkEditorCap?: typeof defaultCheckEditorCap;
}

/**
 * Build the Hocuspocus `onAuthenticate` hook: a full re-authentication, never a trust of the token alone.
 *
 *   1. The token verifies (signature, expiry, a strict access vector naming the token's own actor and Page) and its
 *      Page is the document being opened.
 *   2. A fresh probe of the primary: its whole vector must equal the token's and its epoch the token's epoch. An
 *      active actor who may read the Page, a live (not deleted) Markdown Page, a draft only for its author. A token
 *      minted editable needs a fresh edit allow too: it is refused, never quietly downgraded. The credential the token
 *      was minted with must still be valid; one that cannot be read is refused as well.
 *   3. The connection is registered under a server id and its editor slot is acquired; the final readonly goes into
 *      both `connectionConfig.readOnly` and the fixed context. Anything failing after registration disposes it.
 *
 * Every refusal is the same generic error, so nothing about the Page or the token leaks.
 */
export function createOnAuthenticate(deps: OnAuthenticateDeps) {
  const checkCap = deps.checkEditorCap ?? defaultCheckEditorCap;

  return async (data: onAuthenticatePayload): Promise<CollabContext> => {
    const { documentName, token, requestParameters, request } = data;
    const presented = token && token.length > 0 ? token : (requestParameters.get('token') ?? '');
    if (presented.length === 0) {
      debug('reject: no token presented');
      throw new CollabNotAuthorizedError();
    }

    const claims = deps.wsTokenUtil.verifyWsToken(presented);
    if (!claims) {
      sampledWarn(
        `onAuthenticate rejected a connection: wsToken verify failed for document ${String(documentName)} (expired / bad signature / secret mismatch / clock skew / missing access vector)`,
      );
      throw new CollabNotAuthorizedError();
    }
    if (claims.pageId !== documentName) {
      debug('reject: token.pageId %s != documentName %s', claims.pageId, documentName);
      throw new CollabNotAuthorizedError();
    }

    let probe: Awaited<ReturnType<CollabAuthorizationPort['probe']>>;
    let credential: Awaited<ReturnType<CollabAuthorizationPort['checkCredential']>>;
    try {
      [probe, credential] = await Promise.all([
        deps.authorization.probe(claims.pageId, claims.userId),
        deps.authorization.checkCredential(claims.userId, claims.cred, claims.readonly ? 'pages:read' : 'pages:write'),
      ]);
    } catch {
      debug('reject: authorization probe failed for page %s', claims.pageId);
      throw new CollabNotAuthorizedError();
    }
    if (credential !== 'live') {
      debug('reject: the credential behind the token is revoked (page %s)', claims.pageId);
      throw new CollabNotAuthorizedError();
    }
    if (probe.kind !== 'versioned') throw new CollabNotAuthorizedError();
    const { facts, decisions } = probe;
    if (!equalSerializedAccessVector(probe.av, claims.av) || facts.epoch !== claims.epoch) {
      debug('reject: page %s access vector or epoch moved since the token was minted', claims.pageId);
      throw new CollabNotAuthorizedError();
    }
    if (facts.contentType === 'artifact' || facts.status === DELETED_STATUS) throw new CollabNotAuthorizedError();
    if (facts.status === DRAFT_STATUS && facts.creatorId !== claims.userId) throw new CollabNotAuthorizedError();
    if (decisions.read !== 'allow') throw new CollabNotAuthorizedError();
    if (!claims.readonly && decisions.edit !== 'allow') throw new CollabNotAuthorizedError();

    const transport = deps.rechecker.transportFor(request as object);
    const access = deps.rechecker.createAccess(
      { userId: claims.userId, pageId: claims.pageId, readonly: claims.readonly, epoch: facts.epoch, av: claims.av, credential: claims.cred },
      decisions,
      transport,
    );

    try {
      let readonly = claims.readonly;
      if (!readonly) readonly = Boolean((await checkCap(claims.pageId)).readonly);
      if (!readonly && !(await deps.rechecker.acquireEditorSlot(access.connectionId))) {
        if (!access.current().open) throw new CollabNotAuthorizedError();
        sampledWarn(`onAuthenticate promoted a connection to readonly: editor cap reached for page ${claims.pageId}`);
        readonly = true;
      }
      if (!access.current().open) throw new CollabNotAuthorizedError();
      deps.rechecker.admit(access.connectionId, readonly);
      data.connectionConfig.readOnly = readonly;
      debug('accept: user=%s page=%s readonly=%s connection=%s', claims.userId, claims.pageId, readonly, access.connectionId);
      return {
        userId: claims.userId,
        pageId: claims.pageId,
        readonly,
        epoch: facts.epoch,
        av: claims.av,
        connectionId: access.connectionId,
        credential: claims.cred,
      };
    } catch (err) {
      await deps.rechecker.disposeAccess(access.connectionId);
      throw err instanceof CollabNotAuthorizedError ? err : new CollabNotAuthorizedError();
    }
  };
}

export interface OnTokenSyncDeps {
  wsTokenUtil: CollabWsTokenUtil;
  authorization: Pick<CollabAuthorizationPort, 'probe'>;
  rechecker: Pick<CollabAuthorizationRechecker, 'accessFor' | 'closeAccess' | 'recordDecisions'>;
}

/**
 * Build the `onTokenSync` hook. A token a live connection sends is checked like an authentication token (signature,
 * the connection's own actor and Page) and the Page is probed afresh, but the connection's fixed identity — its id,
 * epoch, vector, readonly and credential — is never replaced: a token sync returns no context additions. A token that
 * fails, one minted with another credential, or a fresh probe that loses the Page, closes the real socket so the client
 * re-authenticates from scratch.
 */
export function createOnTokenSync(deps: OnTokenSyncDeps) {
  return async (data: { token: string; context: CollabContext }): Promise<void> => {
    const { context } = data;
    if (!context?.connectionId) throw new CollabNotAuthorizedError();
    const access = deps.rechecker.accessFor(context);
    const claims = data.token ? deps.wsTokenUtil.verifyWsToken(data.token) : null;
    if (!claims || claims.userId !== context.userId || claims.pageId !== context.pageId) {
      deps.rechecker.closeAccess(access.connectionId, 'page-access-revoked');
      throw new CollabNotAuthorizedError();
    }
    if (!equalWsCredentialRef(claims.cred, context.credential)) {
      deps.rechecker.closeAccess(access.connectionId, 'credential-revoked');
      throw new CollabNotAuthorizedError();
    }
    try {
      deps.rechecker.recordDecisions(access.connectionId, await deps.authorization.probe(context.pageId, context.userId));
    } catch {
      // An unreadable decision keeps the last definite one.
    }
  };
}

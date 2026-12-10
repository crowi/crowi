/**
 * Delivery of an HTML artifact attached to a Page and embedded in its Markdown body: the mint route (contract) and
 * the token-delivery route (hand-coded, raw HTML). Reading the host Page is the whole authorization.
 *
 * Must register after registerRevisionRoutes — the mint route relies on the /pages/* JWT middleware that
 * registration installs. The delivery route sits outside /pages/* because the signed token is the only credential
 * available on the artifact origin.
 */
import type { Readable } from 'node:stream';

import { mintEmbeddedArtifactUrlRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import { Types } from 'mongoose';

import { EMBEDDED_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import { ARTIFACT_TOKEN_TTL_SECONDS, ARTIFACT_URL_ERROR_MESSAGES, prepareArtifactDelivery } from 'src/artifact/delivery';
import { mintArtifactEmbeddedToken, resolveArtifactEmbeddedTokenKey, verifyArtifactEmbeddedToken } from 'src/artifact/embedded-token';
import { resolveArtifactPolicySnapshot } from 'src/artifact/policy';
import type Crowi from 'src/crowi';
import type { AttachmentDocument, AttachmentModel } from 'src/models/attachment';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import { isMissingFileError } from 'src/util/file-uploader';
import { isValidObjectId } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INTERNAL_ERROR_BODY, INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:artifact-embedded');

// Every refusal of the delivery route returns this text, so a token holder cannot tell the causes apart.
const NOT_FOUND_TEXT = 'Not found.';
const SERVE_FAILED_TEXT = 'Artifact could not be served.';

const textResponse = (status: number, body: string): Response => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// One body for every attachment-side reason, so it cannot be used to probe another page's attachments.
const ATTACHMENT_NOT_FOUND_BODY = { error: { code: 'ATTACHMENT_NOT_FOUND' as const, message: 'Attachment not found' } };

/**
 * The attachment, only when it may be embedded in `pageId`: it belongs to that Page, passed artifact ingest at
 * upload, and is HTML within the size ceiling. The row decides — digest markers inside the file prove nothing.
 */
export async function loadEmbeddableAttachment(Attachment: AttachmentModel, attachmentId: string, pageId: string): Promise<AttachmentDocument | null> {
  const attachment = await Attachment.findById(attachmentId);
  if (!attachment) return null;
  if (String(attachment.page) !== pageId) return null;
  if (!(attachment.artifact?.ingestedAt instanceof Date)) return null;
  if (attachment.fileFormat !== 'text/html') return null;
  if (!(attachment.fileSize > 0 && attachment.fileSize <= EMBEDDED_ARTIFACT_MAX_BYTES)) return null;
  return attachment;
}

/** `null` once the file turns out longer than `maxBytes`. */
async function readUpTo(stream: Readable, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of stream) {
    received += (chunk as Buffer).length;
    // Leaving the loop destroys the stream.
    if (received > maxBytes) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export const registerEmbeddedArtifactRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const Attachment = crowi.model('Attachment');

  // The URL serves the attachment's content, so it takes the attachment read scope.
  applyScope(app, mintEmbeddedArtifactUrlRoute, 'attachments:read');

  app.get('/artifact/:pageId{[0-9a-fA-F]{24}}/attachments/:attachmentId{[0-9a-fA-F]{24}}', async (c) => {
    // Compared with the token verbatim: the mint route only ever builds the URL from the ids it signed.
    const pageId = c.req.param('pageId');
    const attachmentId = c.req.param('attachmentId');
    const token = c.req.query('t');

    const finish = (outcome: string, response: Response): Response => {
      debug('serveEmbeddedArtifact', { pageId, attachmentId, outcome });
      return response;
    };
    const notFound = (outcome: string) => finish(outcome, textResponse(404, NOT_FOUND_TEXT));
    const failed = () => finish('V-6', textResponse(500, SERVE_FAILED_TEXT));

    if (typeof token !== 'string' || token.length === 0) return notFound('V-1');
    const payload = verifyArtifactEmbeddedToken(resolveArtifactEmbeddedTokenKey(), token, { pageId, attachmentId }, Date.now());
    if (payload === null) return notFound('V-1');

    try {
      const authorized = isValidObjectId(payload.u)
        ? await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), new Types.ObjectId(payload.u), 'read', { lifecycle: 'any' })
        : ({ decision: 'deny-hidden' } as const);
      if (authorized.decision !== 'allow') return notFound('V-2');

      const attachment = await loadEmbeddableAttachment(Attachment, attachmentId, pageId);
      if (!attachment) return notFound('V-3');

      const snapshot = resolveArtifactPolicySnapshot(crowi);
      if (snapshot.deliveryMode === 'disabled') return notFound('V-5');

      let body: string | null;
      try {
        body = await readUpTo(await Attachment.findDeliveryFile(attachment), EMBEDDED_ARTIFACT_MAX_BYTES);
      } catch (err) {
        if (isMissingFileError(err)) return notFound('V-3');
        throw err;
      }
      if (body === null) return failed();

      const delivery = prepareArtifactDelivery(body, snapshot);
      if (!delivery.ok) return failed();

      const headers: Record<string, string> = {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': delivery.header,
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(delivery.body, 'utf8')),
      };
      return finish('ok', new Response(delivery.body, { status: 200, headers }));
    } catch {
      return failed();
    }
  });

  return app.openapi(mintEmbeddedArtifactUrlRoute, async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const { attachmentId } = c.req.valid('json');

    if (!isValidObjectId(id)) return c.json(INVALID_PAGE_ID_BODY, 400);
    const pageId = new Types.ObjectId(id).toHexString();
    const log = (outcome: 'ok' | 'error') => debug('mintEmbeddedArtifactUrl', { pageId, attachmentId, outcome });

    try {
      const authorized = await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), user._id, 'read', { lifecycle: 'any' });
      if (authorized.decision !== 'allow') {
        log('error');
        return c.json(PAGE_NOT_FOUND_BODY, 404);
      }
      if (!(await loadEmbeddableAttachment(Attachment, attachmentId, pageId))) {
        log('error');
        return c.json(ATTACHMENT_NOT_FOUND_BODY, 404);
      }

      const snapshot = resolveArtifactPolicySnapshot(crowi);
      if (snapshot.deliveryMode === 'disabled') {
        log('error');
        const reason = 'ARTIFACT_DELIVERY_NOT_CONFIGURED' as const;
        return c.json({ error: { code: 'ARTIFACT_URL_UNAVAILABLE' as const, reason, message: ARTIFACT_URL_ERROR_MESSAGES[reason] } }, 422);
      }

      const expiresAtMs = Date.now() + ARTIFACT_TOKEN_TTL_SECONDS * 1000;
      const token = mintArtifactEmbeddedToken(resolveArtifactEmbeddedTokenKey(), { p: pageId, a: attachmentId, u: user._id.toString(), e: expiresAtMs });
      const url = `${snapshot.artifactOrigin}/api/artifact/${pageId}/attachments/${attachmentId}?t=${token}`;

      log('ok');
      return c.json({ url, expiresAt: new Date(expiresAtMs).toISOString() }, 200);
    } catch {
      log('error');
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};

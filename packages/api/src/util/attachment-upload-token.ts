import { type AttachmentUploadTokenPayload, AttachmentUploadTokenPayloadSchema } from '@crowi/api-contract';

import { createSignedTokenUtil, type SignedTokenResult } from './signed-token-factory';

/**
 * Issuer claim for the signed upload URL `POST /pages/{pageId}/attachment-uploads`
 * hands out. Distinct from every other issuer sharing `SECRET_TOKEN`
 * (`crowi-mail-token`, the WebSocket channels, web sessions), so a token
 * minted for another purpose never authorizes `PUT /attachment-uploads/{token}`.
 */
export const ATTACHMENT_UPLOAD_TOKEN_ISSUER = 'crowi-attachment-upload';

/** 10 minutes. Not single-use: within this window the URL can be PUT to repeatedly. */
export const ATTACHMENT_UPLOAD_TOKEN_TTL_SECONDS = 600;

/** Claims signed at issue time; `iat` / `exp` are added by the factory. */
export interface AttachmentUploadTokenClaims {
  /** Issuing user id. */
  sub: string;
  /** Issuer's `apiCredentialVersion`; the PUT refuses the URL once it moves. */
  apiCredentialVersion: number;
  pageId: string;
  filename: string;
  /** Effective MIME resolved at issue time; the PUT stores exactly this. */
  mime: string;
  /** Declared byte size; the PUT's `Content-Length` must equal it. */
  size: number;
  /** The upload was declared as an artifact, so the PUT must ingest it. */
  artifact?: true;
}

export function createAttachmentUploadTokenUtil() {
  const util = createSignedTokenUtil<AttachmentUploadTokenClaims, AttachmentUploadTokenPayload>({
    issuer: ATTACHMENT_UPLOAD_TOKEN_ISSUER,
    ttlSeconds: ATTACHMENT_UPLOAD_TOKEN_TTL_SECONDS,
    payloadSchema: AttachmentUploadTokenPayloadSchema,
  });

  return {
    signUploadToken: (claims: AttachmentUploadTokenClaims): SignedTokenResult => util.sign(claims),
    verifyUploadToken: (token: string): AttachmentUploadTokenPayload | null => util.verify(token),
    issuer: ATTACHMENT_UPLOAD_TOKEN_ISSUER,
    ttlSeconds: ATTACHMENT_UPLOAD_TOKEN_TTL_SECONDS,
  };
}

export type AttachmentUploadTokenUtil = ReturnType<typeof createAttachmentUploadTokenUtil>;

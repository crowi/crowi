/**
 * Delivery token for an artifact embedded in a Markdown page (an attachment, not a Revision). Its key and payload
 * are separate from the page artifact token's, so neither token can verify on the other's route: a mix-up fails on
 * the MAC. Must not import `./ingest`.
 */
import crypto from 'node:crypto';

import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';

import { verifyArtifactTokenEnvelope } from './delivery';

export const ARTIFACT_EMBEDDED_TOKEN_HKDF_INFO = 'crowi:artifact-embedded-hmac:v1';

export interface ArtifactEmbeddedTokenPayload {
  /** Host page id. */
  readonly p: string;
  /** Attachment id. */
  readonly a: string;
  /** User id the URL was minted for; the delivery route re-authorizes this user. */
  readonly u: string;
  readonly e: number; // epoch milliseconds
}

const PAYLOAD_KEYS = ['p', 'a', 'u', 'e'] as const;

export function deriveArtifactEmbeddedTokenKey(secret: string): Buffer {
  const okm = crypto.hkdfSync('sha256', secret, Buffer.alloc(0), ARTIFACT_EMBEDDED_TOKEN_HKDF_INFO, 32);
  return Buffer.from(okm);
}

export function resolveArtifactEmbeddedTokenKey(): Buffer {
  return deriveArtifactEmbeddedTokenKey(resolveSignedTokenSecret());
}

export function mintArtifactEmbeddedToken(key: Buffer, payload: ArtifactEmbeddedTokenPayload): string {
  const canonical: ArtifactEmbeddedTokenPayload = { p: payload.p, a: payload.a, u: payload.u, e: payload.e };
  const payloadPart = Buffer.from(JSON.stringify(canonical)).toString('base64url');
  const mac = crypto.createHmac('sha256', key).update(payloadPart).digest('base64url');
  return `${payloadPart}.${mac}`;
}

function isArtifactEmbeddedTokenPayload(value: unknown): value is ArtifactEmbeddedTokenPayload {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== PAYLOAD_KEYS.length || !PAYLOAD_KEYS.every((key) => key in v)) return false;
  return typeof v.p === 'string' && typeof v.a === 'string' && typeof v.u === 'string' && typeof v.e === 'number' && Number.isFinite(v.e);
}

/** Verifies shape, MAC, expiry, attachment id, then page id. Never throws: every failure is `null`. */
export function verifyArtifactEmbeddedToken(
  key: Buffer,
  token: string,
  expected: Readonly<{ pageId: string; attachmentId: string }>,
  nowMs: number,
): ArtifactEmbeddedTokenPayload | null {
  const decoded = verifyArtifactTokenEnvelope(key, token);
  if (!isArtifactEmbeddedTokenPayload(decoded)) return null;
  if (!(nowMs < decoded.e)) return null;
  if (decoded.a !== expected.attachmentId) return null;
  if (decoded.p !== expected.pageId) return null;
  return decoded;
}

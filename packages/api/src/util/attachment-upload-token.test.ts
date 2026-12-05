import jwt from 'jsonwebtoken';

import { ATTACHMENT_UPLOAD_TOKEN_ISSUER, ATTACHMENT_UPLOAD_TOKEN_TTL_SECONDS, createAttachmentUploadTokenUtil } from './attachment-upload-token';
import { createMailTokenUtil } from './mail-token';
import { resolveSignedTokenSecret } from './signed-token-factory';

describe('createAttachmentUploadTokenUtil', () => {
  const claims = { sub: '507f1f77bcf86cd799439011', pageId: '507f1f77bcf86cd799439012', filename: 'photo.png', mime: 'image/png', size: 1234 };

  it('round-trips sign → verify', () => {
    const util = createAttachmentUploadTokenUtil();
    const { token } = util.signUploadToken(claims);

    expect(util.verifyUploadToken(token)).toEqual(expect.objectContaining(claims));
  });

  it('expires 600 seconds after issue', () => {
    expect(ATTACHMENT_UPLOAD_TOKEN_TTL_SECONDS).toBe(600);
    const before = Date.now();
    const { token, expiresAt } = createAttachmentUploadTokenUtil().signUploadToken(claims);
    const payload = jwt.decode(token) as { iat: number; exp: number };

    expect(payload.exp - payload.iat).toBe(600);
    expect(expiresAt.getTime()).toBe(payload.exp * 1000);
    expect(expiresAt.getTime() - before).toBeGreaterThan(599 * 1000);
  });

  it('rejects a token from another issuer (mail token)', () => {
    const { token } = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: claims.sub, email: 'a@example.com' });
    expect(createAttachmentUploadTokenUtil().verifyUploadToken(token)).toBeNull();
  });

  it('rejects a tampered token', () => {
    const { token } = createAttachmentUploadTokenUtil().signUploadToken(claims);
    // A character in the middle of the signature: the last one only carries
    // padding bits and may decode to the same bytes.
    const i = token.length - 10;
    const tampered = `${token.slice(0, i)}${token[i] === 'A' ? 'B' : 'A'}${token.slice(i + 1)}`;
    expect(createAttachmentUploadTokenUtil().verifyUploadToken(tampered)).toBeNull();
  });

  it('rejects an expired token', () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const expired = jwt.sign({ ...claims, iat: past - 600, exp: past }, resolveSignedTokenSecret(), {
      issuer: ATTACHMENT_UPLOAD_TOKEN_ISSUER,
      algorithm: 'HS256',
    });
    expect(createAttachmentUploadTokenUtil().verifyUploadToken(expired)).toBeNull();
  });

  it('rejects a correctly signed token whose claims are incomplete', () => {
    const withoutSize = { sub: claims.sub, pageId: claims.pageId, filename: claims.filename, mime: claims.mime };
    const incomplete = jwt.sign({ ...withoutSize, iat: Math.floor(Date.now() / 1000) }, resolveSignedTokenSecret(), {
      issuer: ATTACHMENT_UPLOAD_TOKEN_ISSUER,
      algorithm: 'HS256',
      expiresIn: 600,
    });
    expect(createAttachmentUploadTokenUtil().verifyUploadToken(incomplete)).toBeNull();
  });
});

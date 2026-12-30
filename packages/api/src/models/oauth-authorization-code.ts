import crypto from 'node:crypto';

import { Document, Model, Schema, Types, model } from 'mongoose';

import Crowi from 'src/crowi';

/**
 * RFC-0010 §Mongoose models — OAuth 2.0 authorization code (Auth Code +
 * PKCE flow).
 *
 * Issued by `POST /oauth/authorize` after the user consents, exchanged
 * once at `POST /oauth/token` for an access + refresh token. Short-lived
 * (~60s) and single-use:
 *
 *  - Only the SHA-256 **hash** of the opaque code is stored; the plaintext
 *    travels via the redirect URI and is never persisted (same one-way
 *    storage as PATs / refresh tokens).
 *  - A TTL index on `expiresAt` lets MongoDB sweep stale rows; the query
 *    side (`findUsable`) *also* filters `expiresAt > now` because the TTL
 *    monitor runs at most once a minute and could lag the ~60s lifetime.
 *  - `consume` flips `consumedAt` atomically (`findOneAndUpdate`) so two
 *    concurrent token exchanges of the same code cannot both succeed.
 */
const CODE_RANDOM_BYTES = 32;

/**
 * How long a consumed code row is kept (consume time + this) so a replay of
 * the same code can still be recognised and its token family revoked
 * (RFC 6749 §4.1.2 / RFC-0022 §13.4). The existing TTL index sweeps it.
 */
export const AUTH_CODE_REPLAY_RETENTION_MS = 10 * 60 * 1000;

export interface OAuthAuthorizationCodeDocument extends Document {
  _id: Types.ObjectId;
  codeHash: string;
  clientId: string;
  userId: Types.ObjectId;
  /** `User.authVersion` when the code was issued; a code from before a password reset is refused. Missing means 0. */
  authVersion?: number;
  scopes: string[];
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  redirectUri: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
  /** Canonical MCP resource bound at authorize time; absent = unbound (general API). */
  resource?: string;
  /** Token family minted at exchange; stamped by `consume`. */
  familyId?: string;
  /** `User.apiCredentialVersion` at authorize time; absent reads as 1. */
  apiCredentialVersion?: number;
}

export interface OAuthAuthorizationCodeModel extends Model<OAuthAuthorizationCodeDocument> {
  /** Generate a fresh opaque code plaintext + its SHA-256 hash. */
  generateCode(): { code: string; codeHash: string };
  /** SHA-256-hex of an opaque code (the form stored in `codeHash`). */
  hashCode(code: string): string;
  /** A usable (= unconsumed, unexpired) code matching `codeHash`, or null. */
  findUsable(codeHash: string): Promise<OAuthAuthorizationCodeDocument | null>;
  /**
   * Atomically mark a usable code consumed and return it, or null if it was
   * already consumed / expired / unknown. Prevents a code from being
   * exchanged twice even under concurrent requests. Stamps `familyId` and
   * extends `expiresAt` to now + `AUTH_CODE_REPLAY_RETENTION_MS` so a replay
   * stays detectable.
   */
  consume(codeHash: string, familyId: string): Promise<OAuthAuthorizationCodeDocument | null>;
  /** A consumed code row still inside its replay-retention window, or null. */
  findConsumed(codeHash: string, now: Date): Promise<OAuthAuthorizationCodeDocument | null>;
}

export default (_crowi: Crowi) => {
  const schema = new Schema<OAuthAuthorizationCodeDocument, OAuthAuthorizationCodeModel>({
    codeHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    clientId: {
      type: String,
      required: true,
      index: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    authVersion: {
      type: Number,
    },
    scopes: {
      type: [String],
      required: true,
      default: [],
    },
    codeChallenge: {
      type: String,
      required: true,
    },
    codeChallengeMethod: {
      type: String,
      enum: ['S256'],
      required: true,
    },
    redirectUri: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
    resource: {
      type: String,
      required: false,
    },
    familyId: {
      type: String,
      required: false,
    },
    apiCredentialVersion: {
      type: Number,
    },
  });

  // TTL — MongoDB removes rows once `expiresAt` is in the past
  // (`expireAfterSeconds: 0`). The sweep can lag the ~60s lifetime by up
  // to a minute, so `findUsable` / `consume` re-check `expiresAt` too.
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'oauthAuthCode_ttl' });

  schema.statics.hashCode = function (code: string): string {
    return crypto.createHash('sha256').update(code).digest('hex');
  };

  schema.statics.generateCode = function (): { code: string; codeHash: string } {
    const code = crypto.randomBytes(CODE_RANDOM_BYTES).toString('base64url');
    return { code, codeHash: OAuthAuthorizationCode.hashCode(code) };
  };

  schema.statics.findUsable = function (codeHash: string): Promise<OAuthAuthorizationCodeDocument | null> {
    return OAuthAuthorizationCode.findOne({
      codeHash,
      consumedAt: null,
      expiresAt: { $gt: new Date() },
    }).exec();
  };

  schema.statics.consume = function (codeHash: string, familyId: string): Promise<OAuthAuthorizationCodeDocument | null> {
    const now = new Date();
    return OAuthAuthorizationCode.findOneAndUpdate(
      { codeHash, consumedAt: null, expiresAt: { $gt: now } },
      { consumedAt: now, familyId, expiresAt: new Date(now.getTime() + AUTH_CODE_REPLAY_RETENTION_MS) },
      { returnDocument: 'after' },
    ).exec();
  };

  schema.statics.findConsumed = function (codeHash: string, now: Date): Promise<OAuthAuthorizationCodeDocument | null> {
    return OAuthAuthorizationCode.findOne({
      codeHash,
      consumedAt: { $ne: null },
      expiresAt: { $gt: now },
    })
      .read('primary')
      .exec();
  };

  const OAuthAuthorizationCode = model<OAuthAuthorizationCodeDocument, OAuthAuthorizationCodeModel>('OAuthAuthorizationCode', schema);

  return OAuthAuthorizationCode;
};

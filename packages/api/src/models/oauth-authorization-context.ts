import crypto from 'node:crypto';

import { Document, Model, Schema, Types, model } from 'mongoose';

import Crowi from 'src/crowi';

/**
 * A validated authorization request waiting for the user's decision (RFC-0022
 * §10.4). `POST /oauth/authorize/context` creates it; approval or denial spends
 * it once. It lives in MongoDB so any api replica can serve either half.
 *
 * Neither the handle nor the browser-binding cookie value is stored in
 * plaintext. The TTL monitor lags, so reads also require `expiresAt > now`.
 */
const HANDLE_RANDOM_BYTES = 32;

export const AUTH_CONTEXT_TTL_MS = 10 * 60 * 1000;

export interface OAuthAuthorizationContextDocument extends Document {
  _id: Types.ObjectId;
  handleHash: string;
  /** SHA-256 of the browser-binding cookie value. */
  bindingHash: string;
  userId: Types.ObjectId;
  /** `user.authVersion` at creation, so a password change strands the context. */
  authVersion: number;
  clientId: string;
  redirectUri: string;
  /** Bound MCP resource; null only for a seeded client that named none. */
  resource: string | null;
  scopes: string[];
  /** External clients only. */
  scopePreselect: 'read' | 'read_write' | null;
  codeChallenge: string;
  state: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface OAuthAuthorizationContextModel extends Model<OAuthAuthorizationContextDocument> {
  /** A fresh opaque handle plaintext + its SHA-256 hash. */
  generateHandle(): { handle: string; handleHash: string };
  /** SHA-256-hex, the stored form of a handle or a binding value. */
  hashValue(value: string): string;
  /** An unconsumed, unexpired context, or null. */
  findUsable(handleHash: string): Promise<OAuthAuthorizationContextDocument | null>;
  /** Atomically spend a usable context; null if it was already spent or expired. */
  consume(id: Types.ObjectId): Promise<OAuthAuthorizationContextDocument | null>;
}

export default (_crowi: Crowi) => {
  const schema = new Schema<OAuthAuthorizationContextDocument, OAuthAuthorizationContextModel>({
    handleHash: { type: String, required: true, unique: true },
    bindingHash: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    authVersion: { type: Number, required: true },
    clientId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    resource: { type: String, default: null },
    scopes: { type: [String], required: true, default: [] },
    scopePreselect: { type: String, enum: ['read', 'read_write', null], default: null },
    codeChallenge: { type: String, required: true },
    state: { type: String, default: null },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
  });

  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'oauthAuthContext_ttl' });

  schema.statics.hashValue = function (value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
  };

  schema.statics.generateHandle = function (): { handle: string; handleHash: string } {
    const handle = crypto.randomBytes(HANDLE_RANDOM_BYTES).toString('base64url');
    return { handle, handleHash: OAuthAuthorizationContext.hashValue(handle) };
  };

  schema.statics.findUsable = function (handleHash: string): Promise<OAuthAuthorizationContextDocument | null> {
    return OAuthAuthorizationContext.findOne({ handleHash, consumedAt: null, expiresAt: { $gt: new Date() } }).exec();
  };

  schema.statics.consume = function (id: Types.ObjectId): Promise<OAuthAuthorizationContextDocument | null> {
    const now = new Date();
    return OAuthAuthorizationContext.findOneAndUpdate(
      { _id: id, consumedAt: null, expiresAt: { $gt: now } },
      { $set: { consumedAt: now } },
      { returnDocument: 'after' },
    ).exec();
  };

  const OAuthAuthorizationContext = model<OAuthAuthorizationContextDocument, OAuthAuthorizationContextModel>('OAuthAuthorizationContext', schema);

  return OAuthAuthorizationContext;
};

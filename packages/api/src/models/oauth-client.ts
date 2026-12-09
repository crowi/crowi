import { Document, Model, Schema, Types, model } from 'mongoose';

import Crowi from 'src/crowi';

/**
 * RFC-0010 §Mongoose models — OAuth 2.0 client registration.
 *
 * `source: 'seeded'` rows are the first-party clients seeded idempotently at
 * boot (`util/oauth-client-seed.ts`): `crowi-cli` and the `trusted`
 * `crowi-ios` (RFC-0016 Phase 0). Both are **public** clients: no secret
 * (`secretHash: null`), PKCE only. `crowi-cli`'s `redirectUris` list the
 * loopback hosts and `crowi-ios`'s its custom-scheme callback; how they are
 * matched is in `util/oauth-redirect-uri.ts`.
 *
 * `source: 'cimd'` rows are external clients identified by an `https:` URL as
 * `client_id` (RFC-0022 §5). Whether such a row is accepted depends on its
 * `status` and the administrator's policy — read rows through
 * `service/oauth-client-resolver.ts`, never directly. Their redirect set is the
 * approved snapshot, not `redirectUris`.
 */
export type OAuthClientType = 'public' | 'confidential';
export type OAuthClientSource = 'seeded' | 'cimd';
export type OAuthClientStatus = 'pending' | 'active' | 'revoked';

/** The last verified client metadata document of an external client. */
export interface OAuthClientMetadataSnapshot {
  clientName: string;
  redirectUris: string[];
  fetchedAt: Date;
}

export type OAuthClientLifecycleResult = { ok: true; client: OAuthClientDocument } | { ok: false; reason: 'not_found' | 'wrong_state' };

export interface OAuthClientDocument extends Document {
  _id: Types.ObjectId;
  clientId: string;
  name: string;
  type: OAuthClientType;
  /** Confidential clients only; `null` for public (PKCE) clients. */
  secretHash: string | null;
  redirectUris: string[];
  allowedScopes: string[];
  /** External clients only: the grants their metadata document allows. */
  grantTypes: string[];
  firstParty: boolean;
  source: OAuthClientSource;
  status: OAuthClientStatus;
  /** Name and redirect set as of the approval; the only values an external client is judged by. */
  approvedName: string | null;
  approvedRedirectUris: string[];
  lastMetadata: OAuthClientMetadataSnapshot | null;
  metadataHost: string | null;
  requestedBy: Types.ObjectId | null;
  addedBy: Types.ObjectId | null;
  approvedBy: Types.ObjectId | null;
  approvedAt: Date | null;
  revokedBy: Types.ObjectId | null;
  revokedAt: Date | null;
  lastAuthorizedAt: Date | null;
  lastUsedAt: Date | null;
  /**
   * RFC-0016 §4.4/§14 — a `trusted` **and** `firstParty` client (i) skips
   * the web consent screen (the authorize page auto-submits instead of
   * rendering `ConsentCard` — `hono/handlers/oauth.ts` / the web
   * `/oauth/authorize` page) and (ii) may register a custom URI scheme as
   * a `redirectUri`, accepted only via exact string match
   * (`util/oauth-redirect-uri.ts`). Only the boot-time seed
   * (`util/oauth-client-seed.ts`) sets it: an external (`cimd`) row is never
   * trusted or first-party.
   */
  trusted: boolean;
  createdAt: Date;
}

export interface OAuthClientModel extends Model<OAuthClientDocument> {
  findByClientId(clientId: string): Promise<OAuthClientDocument | null>;
  /** Rows with a known `source` and `status`, seeded first, then newest first. */
  listForInventory(limit: number): Promise<OAuthClientDocument[]>;
  /** `pending` (with fetched metadata) -> `active`, snapshotting name and redirect set. */
  approveCimdClient(clientId: string, adminId: Types.ObjectId): Promise<OAuthClientLifecycleResult>;
  /** `pending` | `active` -> `revoked`. Nothing leaves `revoked`. */
  revokeCimdClient(clientId: string, adminId: Types.ObjectId): Promise<OAuthClientLifecycleResult>;
  /** `active` -> `pending`, keeping the approval snapshot. */
  returnCimdClientToPending(clientId: string): Promise<OAuthClientLifecycleResult>;
}

const metadataSnapshotSchema = new Schema<OAuthClientMetadataSnapshot>(
  {
    clientName: { type: String, required: true },
    redirectUris: { type: [String], required: true },
    fetchedAt: { type: Date, required: true },
  },
  { _id: false },
);

export default (_crowi: Crowi) => {
  const schema = new Schema<OAuthClientDocument, OAuthClientModel>({
    clientId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
    },
    type: {
      type: String,
      enum: ['public', 'confidential'],
      required: true,
    },
    secretHash: {
      type: String,
      default: null,
    },
    redirectUris: {
      type: [String],
      required: true,
      default: [],
    },
    allowedScopes: {
      type: [String],
      required: true,
      default: [],
    },
    firstParty: {
      type: Boolean,
      required: true,
      default: false,
    },
    trusted: {
      type: Boolean,
      required: true,
      default: false,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
    // No default for `source` / `status`: a creation that forgets either fails.
    source: {
      type: String,
      enum: ['seeded', 'cimd'],
      required: true,
    },
    status: {
      type: String,
      enum: ['pending', 'active', 'revoked'],
      required: true,
    },
    approvedName: { type: String, default: null },
    approvedRedirectUris: { type: [String], default: [] },
    lastMetadata: { type: metadataSnapshotSchema, default: null },
    metadataHost: { type: String, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    addedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    revokedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    revokedAt: { type: Date, default: null },
    lastAuthorizedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    grantTypes: { type: [String], default: [] },
  });

  // Runs for `create` / `save` only; the resolver re-checks the same values on read.
  schema.pre('validate', function () {
    if (this.source !== 'cimd') return;
    if (this.type !== 'public' || this.secretHash !== null || this.firstParty !== false || this.trusted !== false) {
      throw new Error('An external OAuth client must be public, without a secret, and neither first-party nor trusted.');
    }
  });

  schema.statics.findByClientId = function (clientId: string): Promise<OAuthClientDocument | null> {
    return OAuthClient.findOne({ clientId }).exec();
  };

  schema.statics.listForInventory = function (limit: number): Promise<OAuthClientDocument[]> {
    // `source: -1` is a descending string sort, which puts `seeded` before `cimd`.
    return OAuthClient.find({ source: { $in: ['seeded', 'cimd'] }, status: { $in: ['pending', 'active', 'revoked'] } })
      .sort({ source: -1, createdAt: -1 })
      .limit(limit)
      .exec();
  };

  /** Explains a transition that matched nothing. */
  const transitionResult = async (clientId: string, updated: OAuthClientDocument | null): Promise<OAuthClientLifecycleResult> => {
    if (updated) return { ok: true, client: updated };
    const current = await OAuthClient.findByClientId(clientId);
    return { ok: false, reason: current?.source === 'cimd' ? 'wrong_state' : 'not_found' };
  };

  schema.statics.approveCimdClient = async function (clientId: string, adminId: Types.ObjectId): Promise<OAuthClientLifecycleResult> {
    // A pipeline update so the snapshot is taken from `lastMetadata` in the same write.
    const updated = await OAuthClient.findOneAndUpdate(
      { clientId, source: 'cimd', status: 'pending', lastMetadata: { $ne: null } },
      [
        {
          $set: {
            status: 'active',
            approvedName: '$lastMetadata.clientName',
            approvedRedirectUris: '$lastMetadata.redirectUris',
            approvedBy: adminId,
            approvedAt: new Date(),
          },
        },
      ],
      { returnDocument: 'after', updatePipeline: true },
    ).exec();
    return transitionResult(clientId, updated);
  };

  schema.statics.revokeCimdClient = async function (clientId: string, adminId: Types.ObjectId): Promise<OAuthClientLifecycleResult> {
    const updated = await OAuthClient.findOneAndUpdate(
      { clientId, source: 'cimd', status: { $in: ['pending', 'active'] } },
      { $set: { status: 'revoked', revokedBy: adminId, revokedAt: new Date() } },
      { returnDocument: 'after' },
    ).exec();
    return transitionResult(clientId, updated);
  };

  schema.statics.returnCimdClientToPending = async function (clientId: string): Promise<OAuthClientLifecycleResult> {
    const updated = await OAuthClient.findOneAndUpdate(
      { clientId, source: 'cimd', status: 'active' },
      { $set: { status: 'pending' } },
      { returnDocument: 'after' },
    ).exec();
    return transitionResult(clientId, updated);
  };

  const OAuthClient = model<OAuthClientDocument, OAuthClientModel>('OAuthClient', schema);

  return OAuthClient;
};

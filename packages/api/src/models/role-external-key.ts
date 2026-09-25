import type { Document, Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureCollectionAndIndexes } from './authorization-model-support';

/**
 * `(provider, externalId) → roleId`: the stable external identity of a Role, independent of its display
 * name, so a rename never breaks a mapping to an outside identity provider's group. Unlike the eight
 * authority models this one confers no access, so it is an ordinary registered model.
 */
export interface RoleExternalKeyDocument extends Document {
  _id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  createdAt: Date;
}

// biome-ignore lint/suspicious/noEmptyInterface: no statics — the mapping is written by the admin routes.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface RoleExternalKeyModel extends Model<RoleExternalKeyDocument> {}

const roleExternalKeySchema = new Schema<RoleExternalKeyDocument, RoleExternalKeyModel>(
  {
    provider: { type: String, required: true },
    externalId: { type: String, required: true },
    roleId: { type: Schema.Types.ObjectId, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
roleExternalKeySchema.index({ provider: 1, externalId: 1 }, { unique: true });
roleExternalKeySchema.index({ roleId: 1 });

export const RoleExternalKey = (_crowi: Crowi) => model<RoleExternalKeyDocument, RoleExternalKeyModel>('RoleExternalKey', roleExternalKeySchema);

export async function ensureRoleExternalKeyIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes('role-external-key', crowi.model('RoleExternalKey'), [
    { key: { provider: 1, externalId: 1 }, unique: true },
    { key: { roleId: 1 } },
  ]);
}

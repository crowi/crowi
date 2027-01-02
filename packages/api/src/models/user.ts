import { UsernameSchema } from '@crowi/api-contract';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import Debug from 'debug';
import type { PaginateModel, PaginateOptions, PaginateResult } from 'mongoose';
import { Document, model, type PipelineStage, Schema, Types } from 'mongoose';
import Crowi from 'src/crowi';
import { NEXT_API_CREDENTIAL_VERSION } from 'src/service/api-credential-version';
import { assertWritableImportStep, type ImportStepContext } from 'src/service/import/authority';
import type { PlannedPerson } from 'src/service/import/people-roles';
import { INITIAL_API_CREDENTIAL_VERSION } from 'src/util/jwt';
import { createLogger } from 'src/util/logger';
import { createMailTokenUtil } from 'src/util/mail-token';
import { applyPaginatePlugin } from 'src/util/mongoose-paginate';
import {
  importPlaceholderEmail,
  isReservedAccountEmail,
  RESERVED_ACCOUNT_EMAIL_MESSAGE,
  RESERVED_ACCOUNT_EMAIL_PATTERN,
} from 'src/util/reserved-account-email';
import { guarded } from './authorization-model-support';
import {
  MFA_NO_ATTEMPTS,
  type MfaAttemptState,
  type MfaChallenge,
  nextCounter,
  type PasskeyCredential,
  type TwoFactorState,
} from './user-authentication-state';

const STATUS_REGISTERED = 1;
const STATUS_ACTIVE = 2;
const STATUS_SUSPENDED = 3;
const STATUS_DELETED = 4;
const STATUS_INVITED = 5;

/**
 * Case-insensitive collation for the username / email unique indexes
 * (feature-user-identity-uniqueness §b). `strength: 2` folds case (and
 * accents) so `Sotarok` and `sotarok` collide, while the stored value keeps
 * its original casing (display is verbatim). Kept as a module constant so the
 * schema declaration and the migration's duplicate detection use the exact
 * same locale/strength.
 */
export const USER_UNIQUE_COLLATION = { locale: 'en', strength: 2 } as const;

/** Index specs shared by the schema and the `user-passkey-indexes` migration. */
export const PASSKEY_CREDENTIAL_INDEX = [
  { 'mfa.passkeys.credentialId': 1 },
  {
    name: 'user_passkey_credential_unique',
    unique: true,
    partialFilterExpression: { 'mfa.passkeys.credentialId': { $type: 'string' } },
    collation: { locale: 'simple' },
  },
] as const;
export const PASSKEY_USER_HANDLE_INDEX = [
  { 'mfa.passkeyUserHandle': 1 },
  {
    name: 'user_passkey_user_handle_unique',
    unique: true,
    partialFilterExpression: { 'mfa.passkeyUserHandle': { $type: 'string' } },
    collation: { locale: 'simple' },
  },
] as const;

/**
 * Build the tombstone identity for a user being logically deleted
 * (feature-migration-framework §Phase 5, tombstone approach — 2026-06-04).
 *
 * On STATUS_DELETED we discard the original username / email and replace them
 * with per-id sentinels so the **plain** unique indexes (no
 * `partialFilterExpression`, to stay portable to PostgreSQL) never collide a
 * departed user against a living one, and so a living user can re-claim the
 * freed name. The departed user shows as "deleted user" (Slack-style), so the
 * original values are not preserved anywhere.
 *
 * `email` is `required` so it must always carry a value; `username` is
 * `sparse`-indexed so an unset value would also be index-safe, but we set the
 * tombstone there too for consistency (a deleted user reads back as
 * `deleted-<id>` everywhere rather than sometimes blank).
 */
export function tombstoneIdentity(id: { toString(): string }): { username: string; email: string } {
  const suffix = id.toString();
  return { username: `deleted-${suffix}`, email: `deleted-${suffix}@deleted.invalid` };
}
/** A write of a reserved address, or of the import marker, outside the one path allowed to create them. */
export class ReservedIdentityError extends Error {
  constructor() {
    super(RESERVED_ACCOUNT_EMAIL_MESSAGE);
    this.name = 'ReservedIdentityError';
  }
}

/** An imported person still has the placeholder address, so the account cannot be activated yet. */
export class ImportEmailSetupRequiredError extends Error {
  constructor() {
    super('Set a real email address before activating this imported user');
    this.name = 'ImportEmailSetupRequiredError';
  }
}

export const requiresImportEmailSetup = (user: { importProvenance?: unknown; email?: string | null }): boolean =>
  user.importProvenance != null && isReservedAccountEmail(user.email);

/** The only new documents allowed to carry the import marker and its placeholder address. */
const importPermits = new WeakSet<object>();

const LANG_EN = 'en';
const LANG_JA = 'ja';
// Legacy regional variants ('en-US' / 'en-GB') were retired; only 'en' / 'ja'
// remain. Existing rows carrying a legacy value are coerced to 'en' by the
// `pre('validate')` hook below, so the tightened enum never rejects them.
const LEGACY_LANGS = ['en-US', 'en-GB'];
const THEME_SYSTEM = 'system';
const THEME_LIGHT = 'light';
const THEME_DARK = 'dark';
const PAGE_ITEMS = 50;

export interface UserDocument extends Document {
  _id: Types.ObjectId;
  userId: string;
  image: string | null;
  googleId: string | null;
  githubId: string | null;
  name: string;
  username: string;
  email: string;
  introduction: string;
  password: string;
  lang: 'en' | 'ja';
  /**
   * Preferred UI theme, synced across devices (the web client's
   * `next-themes` localStorage value is the per-device fallback). Defaults
   * to `'system'` (follow the OS setting). Added with `required: false` so
   * existing rows are unaffected — they read back the schema default.
   */
  theme: 'system' | 'light' | 'dark';
  status: number;
  createdAt: Date;
  admin: boolean;
  /**
   * When the user confirmed control of their email address. Set on
   * self-registration activation, invite acceptance, and for admin /
   * installer-created accounts. `null` = unconfirmed (self-registered,
   * pending the activation-link click). Login gates on `status`, not on
   * this field, so existing ACTIVE users are unaffected.
   */
  emailConfirmedAt: Date | null;
  /**
   * Session generation. Every web-session JWT (`access` / `refresh`)
   * carries the value it was minted under as its `av` claim, and the auth
   * middleware rejects a token whose `av` no longer matches. Bumping this
   * therefore signs the account out everywhere at once — which is what a
   * self-service password change does (`hono/handlers/me.ts`).
   *
   * Personal access tokens and OAuth access tokens are deliberately NOT
   * affected: they are revoked through their own records.
   *
   * Optional: rows written before the field existed carry no value, which
   * every reader normalises to 0 (see the schema note on why there is no
   * mongoose `default` here).
   */
  authVersion?: number;
  /**
   * Generation of the account's API credentials (PATs, OAuth tokens and codes,
   * signed upload URLs), separate from `authVersion` so routine password changes
   * leave CLI / MCP clients signed in. Raised only by
   * `raiseApiCredentialVersion` and the password reset. Stamped as 1 on new
   * accounts; readers treat a missing value as 1.
   */
  apiCredentialVersion?: number;
  /**
   * Password-reset link generation. A reset mail token carries the value
   * as of issue time; `POST /auth/reset-password` requires it to still
   * match and increments it as it consumes the token, which is what makes
   * a reset link single-use instead of replayable for its full 1h TTL.
   *
   * Optional for the same reason as `authVersion` above.
   */
  passwordResetGeneration?: number;
  /**
   * Pending email-change generation. Requesting a change increments it and
   * binds the mailed token to the new value, so only the most recent request
   * can still be confirmed. That is what lets a user call off a change they
   * did not want — one started from a stolen session, or sent to a mistyped
   * address — by simply requesting another one.
   *
   * Distinct from `authVersion`, which answers "is the session that asked
   * still valid": bumping that on a mere profile edit would sign the user
   * out of their own account.
   *
   * Optional for the same reason as `authVersion` above.
   */
  emailChangeGeneration?: number;
  /** Set on people created by a data import; kept for the life of the account and never sent to a client. */
  importProvenance?: { runId: string; sourceRefDigest: string };
  /** Raised by every two-factor security transition; challenges carry the value they were issued under. Missing reads as 0. */
  mfaFenceVersion?: number;
  /** Generation of the account's activation links. Missing reads as 0. */
  activationGeneration?: number;
  /** Highest TOTP time step already accepted, so a code is never accepted twice. */
  lastUsedTotpStep?: number | null;
  /** Second-factor attempts spent in the current window. */
  mfaAttempts?: MfaAttemptState;
  /** Sign-in challenges awaiting a second factor. Not selected by default. */
  mfaChallenges?: MfaChallenge[];
  /**
   * Passkeys are independent of TOTP. `passkeyUserHandle` is what a passkey returns at sign-in; it is kept when the
   * last key is removed. None of the three is selected by default.
   */
  mfa?: { totp?: TwoFactorState | null; passkeys?: PasskeyCredential[]; passkeyUserHandle?: string };

  isPasswordSet(): boolean;
  isPasswordValid(password: string): boolean;
  setPassword(password: string): this;
  isEmailSet(): boolean;
  updatePassword(password: string, callback: (err: Error | null, userData: UserDocument) => void): void;
  updateImage(image, callback: (err: Error | null, userData: UserDocument) => void): void;
  /** Signs the web sessions out and voids pending links; `null` when the account is gone. */
  updateEmail(email: string): Promise<UserDocument | null>;
  updateNameAndEmail(name: string, email: string): any;
  deleteImage(callback: (err: Error | null, userData: UserDocument) => void): void;
  updateGoogleId(googleId): Promise<UserDocument>;
  deleteGoogleId(): Promise<UserDocument>;
  updateGitHubId(githubId): Promise<UserDocument>;
  deleteGitHubId(): Promise<UserDocument>;
  activateInvitedUser(username, name, password, callback: (err: Error | null, userData: UserDocument) => void): void;
  removeFromAdmin(callback: (err: Error | null, userData: UserDocument) => void): void;
  makeAdmin(callback: (err: Error | null, userData: UserDocument) => void): void;
  statusActivate(callback: (err: Error | null, userData: UserDocument) => void): void;
  statusSuspend(callback: (err: Error | null, userData: UserDocument) => void): void;
  statusDelete(callback: (err: Error | null, userData: UserDocument) => void): void;
  populateSecrets(): Promise<any>;
}

/**
 * `mongoose-paginate-v2` (unlike the unmaintained `mongoose-paginate`) ships
 * its types by augmenting the `mongoose` module: `PaginateResult` /
 * `PaginateOptions` / `PaginateModel` live on `mongoose`. The result envelope
 * renames `total`→`totalDocs` and `pages`→`totalPages`; handlers absorb that
 * rename so the client-facing JSON contract is unchanged. Re-exported here so
 * existing `import { PaginateResult } from 'models/user'` consumers keep working.
 */
export type { PaginateOptions, PaginateResult } from 'mongoose';

export interface UserModel extends PaginateModel<UserDocument> {
  getLanguageLabels(): Record<string, string>;
  getUserStatusLabels(): any;
  isEmailValid(email): boolean;
  isGitHubAccountValid(organizations): boolean;
  findUsers(options, callback: (err: Error | null, userData: UserDocument[]) => void): void;
  findAllUsers(options?): Promise<UserDocument[]>;
  findUsersByIds(ids, options?): Promise<UserDocument[]>;
  findAdmins(callback: (err: Error | null, admins: UserDocument[]) => void): void;
  findUsersWithPagination(options, query, callback): any;
  findUsersByPartOfEmail(emailPart, options): any;
  findUserByUsername(username): Promise<UserDocument | null>;
  findUserByGoogleId(googleId): Promise<UserDocument | null>;
  findUserByGitHubId(githubId): Promise<UserDocument | null>;
  findUserByEmail(email): Promise<UserDocument | null>;
  /** REGISTERED to ACTIVE for one activation link; `null` when another request already won or the link is stale. */
  activateRegisteredUser(input: { userId: string; email: string; activationGeneration: number }, now: Date): Promise<UserDocument | null>;
  /** INVITED to ACTIVE for one invitation; `null` when it was already accepted. */
  acceptInvitedUser(
    input: { userId: Types.ObjectId; username: string; name: string; passwordHash: string; lang?: string },
    now: Date,
  ): Promise<UserDocument | null>;
  findUserByEmailAndPassword(email: string, password: string): Promise<UserDocument | null>;
  isRegisterableUsername(username, callback: (registerable: boolean) => void): void;
  isRegisterable(email, username, callback: (registerable: boolean, detail: { email?: boolean; username?: boolean }) => void): void;
  removeCompletelyById(id, callback: (err: Error | null, userData: 1 | null) => void): any;
  createUsersByInvitation(emailList, callback): any;
  sendInvitationMail(user: UserDocument): Promise<void>;
  createUserByEmailAndPassword(name, username, email, password, lang, callback): any;
  createUserPictureFilePath(user: UserDocument, ext: string): string;
  getUsernameByPath(path): string | null;

  STATUS_REGISTERED: number;
  STATUS_ACTIVE: number;
  STATUS_SUSPENDED: number;
  STATUS_DELETED: number;
  STATUS_INVITED: number;
  PAGE_ITEMS: number;
  LANG_EN: string;
  LANG_JA: string;
  THEME_SYSTEM: string;
  THEME_LIGHT: string;
  THEME_DARK: string;
}

/**
 * Ids of the ACTIVE users among `ids` (or among all users when `ids` is omitted),
 * read from the primary so a user suspended a moment ago is never counted from a
 * stale secondary. The authorization witness reads use it to decide whether a
 * Role or `everyone` binding still has someone who can act on it; the status is
 * the numeric `User.STATUS_ACTIVE`, never the string `'active'`. Unlike
 * `findUsersByIds`, it lets the caller pin the read preference. A driver failure
 * surfaces as the authorization family's redacted operational error, like every
 * other sanctioned authorization read.
 */
export async function findActiveUserIdsPrimary(
  crowi: Crowi,
  input: { ids?: readonly Types.ObjectId[]; excludeIds?: readonly Types.ObjectId[]; after?: Types.ObjectId; limit: number },
): Promise<Types.ObjectId[]> {
  return guarded('user', async () => {
    const User = crowi.model('User');
    const idFilter: Record<string, unknown> = {};
    if (input.ids) idFilter.$in = [...input.ids];
    if (input.excludeIds && input.excludeIds.length > 0) idFilter.$nin = [...input.excludeIds];
    if (input.after) idFilter.$gt = input.after;
    const filter: Record<string, unknown> = { status: User.STATUS_ACTIVE };
    if (Object.keys(idFilter).length > 0) filter._id = idFilter;
    const rows = await User.find(filter).select('_id').sort({ _id: 1 }).limit(input.limit).read('primary').lean<{ _id: Types.ObjectId }[]>().exec();
    return rows.map((row) => row._id);
  });
}

/**
 * The name, username and status of each user among `ids` who still exists, active or not, so a binding of a suspended
 * user can still be named. A deleted user is returned (with its status) unless `includeDeleted` is false; a missing
 * row is left out; a field the row lacks (an invited user has no username yet) reads as ''.
 */
export async function findUserNamesByIds(
  crowi: Crowi,
  ids: readonly Types.ObjectId[],
  options: { includeDeleted?: boolean } = {},
): Promise<{ id: Types.ObjectId; name: string; username: string; status: number | undefined }[]> {
  if (ids.length === 0) return [];
  const includeDeleted = options.includeDeleted ?? true;
  return guarded('user', async () => {
    const User = crowi.model('User');
    const rows = await User.find({ _id: { $in: [...ids] }, ...(includeDeleted ? {} : { status: { $ne: User.STATUS_DELETED } }) })
      .select('_id name username status')
      .lean<{ _id: Types.ObjectId; name?: string | null; username?: string | null; status?: number }[]>()
      .exec();
    return rows.map((row) => ({ id: row._id, name: row.name ?? '', username: row.username ?? '', status: row.status }));
  });
}

// No defaults (see the `authVersion` note below), including the arrays' implicit `[]`.
const mfaAttemptSchema = new Schema({ windowStartedAt: { type: Date }, count: { type: Number } }, { _id: false });
const mfaChallengeSchema = new Schema(
  {
    tokenHash: { type: String },
    bindingHash: { type: String },
    purpose: { type: String },
    firstFactorAmr: { type: [String], default: undefined },
    fenceVersion: { type: Number },
    stagedPasswordHash: { type: String },
    expiresAt: { type: Date },
    createdAt: { type: Date },
  },
  { _id: false },
);
const pendingEnrollmentSchema = new Schema({ secretEncrypted: { type: String, select: false }, expiresAt: { type: Date } }, { _id: false });
const totpStateSchema = new Schema(
  {
    enabledAt: { type: Date },
    secretEncrypted: { type: String, select: false },
    backupCodeHashes: { type: [String], select: false, default: undefined },
    backupCodesGeneratedAt: { type: Date },
    backupCodesConfirmedAt: { type: Date },
    pendingEnrollment: { type: pendingEnrollmentSchema },
  },
  { _id: false },
);

const importProvenanceSchema = new Schema({ runId: { type: String, required: true }, sourceRefDigest: { type: String, required: true } }, { _id: false });

const passkeySchema = new Schema(
  {
    id: { type: String },
    credentialId: { type: String },
    publicKey: { type: Buffer },
    rpId: { type: String },
    counter: { type: Number },
    deviceType: { type: String },
    backedUp: { type: Boolean },
    transports: { type: [String], default: undefined },
    name: { type: String },
    createdAt: { type: Date },
    lastUsedAt: { type: Date },
  },
  { _id: false, id: false },
);

interface SerializedMfaSecrets {
  mfaChallenges?: unknown;
  importProvenance?: unknown;
  mfa?: {
    totp?: { secretEncrypted?: unknown; backupCodeHashes?: unknown; pendingEnrollment?: { secretEncrypted?: unknown } | null } | null;
    passkeys?: unknown;
    passkeyUserHandle?: unknown;
  };
}

/** The one non-active, credential-less shape an imported person is inserted in. */
function isInertImportDocument(doc: UserDocument): boolean {
  return (
    doc.status === STATUS_SUSPENDED &&
    doc.admin === false &&
    doc.email === importPlaceholderEmail(doc._id.toString()) &&
    doc.emailConfirmedAt == null &&
    doc.importProvenance != null &&
    [doc.password, doc.userId, doc.googleId, doc.githubId, doc.image, doc.introduction].every((value) => value == null)
  );
}

function assertImportIdentityWrite(doc: UserDocument): void {
  const reservedWrite = (doc.isNew || doc.isModified('email')) && isReservedAccountEmail(doc.email);
  const markerWrite = doc.isNew ? doc.importProvenance != null : doc.isModified('importProvenance');
  if (!reservedWrite && !markerWrite) return;
  if (doc.isNew && importPermits.has(doc) && isInertImportDocument(doc)) return;
  throw new ReservedIdentityError();
}

/** `select: false` does not keep a field out of a document that selected it explicitly, so serialization drops them too. */
function omitMfaSecrets<T extends SerializedMfaSecrets>(_doc: unknown, ret: T): T {
  delete ret.mfaChallenges;
  delete ret.importProvenance;
  delete ret.mfa?.passkeys;
  delete ret.mfa?.passkeyUserHandle;
  const totp = ret.mfa?.totp;
  if (totp) {
    delete totp.secretEncrypted;
    delete totp.backupCodeHashes;
    delete totp.pendingEnrollment?.secretEncrypted;
  }
  return ret;
}

/**
 * Create the inert account of an imported person: suspended, no credential, no activation, no home Page, no mail. It
 * takes only the accepted plan step held by the context; a duplicate key propagates to the caller.
 */
export async function insertImportedPerson(crowi: Crowi, planned: PlannedPerson & { kind: 'person.create' }, context: ImportStepContext): Promise<void> {
  const { session, step } = await assertWritableImportStep(context);
  if (step.kind !== 'person.create' || step.userId !== planned.userId) throw new ReservedIdentityError();
  const User = crowi.model('User');
  const doc = new User({
    _id: new Types.ObjectId(step.userId),
    name: step.name,
    username: step.username,
    email: importPlaceholderEmail(step.userId),
    status: STATUS_SUSPENDED,
    admin: false,
    emailConfirmedAt: null,
    createdAt: new Date(session.executionAt),
    lang: LANG_EN,
    theme: THEME_SYSTEM,
    importProvenance: { runId: session.runId, sourceRefDigest: step.sourceRefDigest },
  });
  importPermits.add(doc);
  try {
    await doc.save();
  } finally {
    importPermits.delete(doc);
  }
}

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:user');

  const userEvent = crowi.event('User');

  const userSchema = new Schema<UserDocument, UserModel>({
    userId: String,
    image: String,
    googleId: String,
    githubId: String,
    name: { type: String, index: true },
    // feature-username-validation-contract — `UsernameSchema` (the same
    // schema the request contracts import) is the persistence-boundary
    // final defence for username syntax. `required` stays false: the
    // email-only STATUS_INVITED row created by `createUsersByInvitation`
    // legitimately has no username, and the sparse unique index already
    // depends on that. The validator only runs `UsernameSchema.safeParse`
    // when username is actually being set/changed on save
    // (`isModified('username')`), so an existing document with a legacy
    // non-conforming username can still be saved unchanged (e.g. a
    // different field edit) without retroactively failing validation.
    username: {
      type: String,
      validate: {
        validator: function (value: string): boolean {
          // `this` is typed as a document-or-query union because mongoose
          // validators can also run in a query context (`runValidators` on
          // an update). Only a document carries `isModified`; a bare query
          // has no prior document state to compare against, so treat that
          // case as "being set" and validate unconditionally.
          const modified = 'isModified' in this ? this.isModified('username') : true;
          if (!modified) {
            return true;
          }
          return UsernameSchema.safeParse(value).success;
        },
        message: 'username may only contain letters, digits, hyphens, and underscores (1-64 characters)',
      },
    },
    email: { type: String, required: true },
    introduction: { type: String },
    password: { type: String, select: false },
    lang: {
      type: String,
      enum: Object.values(getLanguageLabels()),
      default: LANG_EN,
    },
    theme: {
      type: String,
      enum: [THEME_SYSTEM, THEME_LIGHT, THEME_DARK],
      default: THEME_SYSTEM,
    },
    status: { type: Number, required: true, default: STATUS_ACTIVE, index: true },
    createdAt: { type: Date, default: Date.now },
    admin: { type: Boolean, default: false, index: true },
    emailConfirmedAt: { type: Date, default: null },
    // Deliberately declared WITHOUT `default: 0`, unlike every other field
    // here. A schema default is applied when a document that lacks the
    // path is hydrated, and mongoose persists init-applied defaults on the
    // next `save()` (they ride along in the delta even though
    // `isModified()` reports false — verified against this schema). For a
    // counter that is bumped with `$inc` from another request that is a
    // lost update: a request holding a doc hydrated *before* a password
    // change would write the counter back to 0 when it saves, quietly
    // resurrecting the sessions that change had just revoked. Rows written
    // before these fields existed simply carry no value, and every reader
    // normalises with `?? 0`; `$inc` treats a missing field as 0 too, so
    // "absent" and "0" stay interchangeable everywhere.
    authVersion: { type: Number },
    apiCredentialVersion: { type: Number },
    passwordResetGeneration: { type: Number },
    emailChangeGeneration: { type: Number },
    importProvenance: { type: importProvenanceSchema, default: undefined },
    mfaFenceVersion: { type: Number },
    activationGeneration: { type: Number },
    lastUsedTotpStep: { type: Number },
    mfaAttempts: { type: mfaAttemptSchema },
    mfaChallenges: { type: [mfaChallengeSchema], select: false, default: undefined },
    mfa: {
      totp: { type: totpStateSchema },
      passkeys: { type: [passkeySchema], select: false, default: undefined },
      passkeyUserHandle: { type: String, select: false },
    },
  });
  userSchema.set('toJSON', { transform: omitMfaSecrets });
  userSchema.set('toObject', { transform: omitMfaSecrets });
  // Not unique: the token's 256 bits of entropy give uniqueness, and a unique multikey index would buy nothing.
  userSchema.index({ 'mfaChallenges.tokenHash': 1 });
  // Unique across accounts; MongoDB does not reject a duplicate within one document, so adding a key also checks that.
  userSchema.index(...PASSKEY_CREDENTIAL_INDEX);
  userSchema.index(...PASSKEY_USER_HANDLE_INDEX);
  applyPaginatePlugin(userSchema);

  // feature-user-identity-uniqueness — DB-level uniqueness on username / email
  // (the final defence; app-layer findOne pre-checks remain only for UX).
  //
  // Tombstone + plain unique (no partialFilterExpression) so this stays
  // portable to a future PostgreSQL backend (citext / lower() + plain UNIQUE).
  // STATUS_DELETED users are renamed to `deleted-<id>` (see tombstoneIdentity /
  // statusDelete), so they never collide a living user and free their name.
  //
  //  - email: required on every user → plain unique + case-insensitive collation.
  //  - username: `sparse` so the INVITED rows created without a username
  //    (createUsersByInvitation sets no `username` field) stay out of the index
  //    and don't collide on a missing value; collation folds case like email.
  //
  // autoIndex is ON (mongoose default) so a fresh install builds these on boot;
  // the `user-unique-prepare` preflight migration dedups + tombstones existing
  // data so the build never hits E11000 on an in-place v1→v2 upgrade.
  userSchema.index({ email: 1 }, { unique: true, collation: USER_UNIQUE_COLLATION });
  userSchema.index({ username: 1 }, { unique: true, sparse: true, collation: USER_UNIQUE_COLLATION });

  // S-1: every path that saves an account as active records its durable activation marker first, so the home Page
  // side effect survives a crash between the save and the 'activated' listener and is drained from the marker.
  // A brand-new account saved active by registration records its marker in `createUserByEmailAndPassword` itself.
  userSchema.pre('save', async function () {
    // Before the activation marker and the credential counters, so a refused write leaves nothing behind.
    assertImportIdentityWrite(this as unknown as UserDocument);
    // Stamped here, not as a schema default: see the `authVersion` note above.
    if (this.isNew && this.apiCredentialVersion == null) this.apiCredentialVersion = INITIAL_API_CREDENTIAL_VERSION;
    // Stamped so the `user-mfa-state` boot migration stays a one-time pass over older rows.
    if (this.isNew && this.mfaFenceVersion == null) this.mfaFenceVersion = 0;
    if (this.isNew && this.activationGeneration == null) this.activationGeneration = 0;
    if (this.isNew || this.status !== STATUS_ACTIVE || !this.isModified('status')) return;
    await crowi.model('UserActivation').ensurePendingMarker(this._id);
  });

  // `onActivated` is async but `emit('activated', ...)` (a synchronous
  // EventEmitter dispatch) does not await it. Track the returned promise so
  // the user-page creation it kicks off — which re-fires page events and
  // fans out to backlink / watch / mention — can be drained by the test
  // harness before disconnect. Production never drains, so this only adds
  // the side-effect to the in-flight set.
  //
  // `onActivated` swallows errors only inside `createUserPage`; its own
  // `findPage()` / `rename()` awaits are not caught, so a rejection there
  // would surface as an unhandled rejection. Attach `.catch(debug)` here so
  // the tracked promise can never reject — symmetric with the other
  // fire-and-forget call sites.
  userEvent.on('activated', (user: UserDocument) => {
    crowi.trackSideEffect(
      Promise.resolve(userEvent.onActivated(user)).catch((err) => {
        debug('userEvent activated handler failed', err);
      }),
    );
  });

  function decideUserStatusOnRegistration() {
    const Config = crowi.model('Config');
    const config = crowi.getConfig();

    if (!config.crowi) {
      return STATUS_ACTIVE; // is this ok?
    }

    // status decided depends on registrationMode
    switch (config.crowi['security:registrationMode']) {
      case Config.SECURITY_REGISTRATION_MODE_OPEN:
        return STATUS_ACTIVE;
      case Config.SECURITY_REGISTRATION_MODE_RESTRICTED:
      case Config.SECURITY_REGISTRATION_MODE_CLOSED: // 一応
        return STATUS_REGISTERED;
      default:
        return STATUS_ACTIVE; // どっちにすんのがいいんだろうな
    }
  }

  /**
   * `Math.random` is unusable here because V8's xorshift128+ state can be
   * recovered from a handful of observed outputs, making later outputs
   * predictable. `crypto.randomInt` draws from the platform CSPRNG and
   * rejection-samples internally, so picking an index this way carries no
   * modulo bias.
   */
  function generateRandomTempPassword() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!=-_';
    const len = 12;

    let password = '';
    for (let i = 0; i < len; i++) {
      password += chars[crypto.randomInt(chars.length)];
    }

    return password;
  }

  /**
   * Generate password hash using SHA-256 (legacy algorithm)
   * This is kept for backward compatibility with existing passwords
   */
  function generatePasswordLegacy(password) {
    const hasher = crypto.createHash('sha256');
    hasher.update(crowi.env.PASSWORD_SEED + password);

    return hasher.digest('hex');
  }

  /**
   * Generate password hash using bcrypt (recommended)
   * Bcrypt hashes start with $2a$ or $2b$ prefix
   */
  function generatePasswordHash(password) {
    const saltRounds = 10;
    return bcrypt.hashSync(password, saltRounds);
  }

  /**
   * Check if a hash is a bcrypt hash
   * Bcrypt hashes start with $2a$ or $2b$ prefix
   */
  function isBcryptHash(hash: string) {
    return hash && (hash.startsWith('$2a$') || hash.startsWith('$2b$'));
  }

  function getLanguageLabels() {
    const lang = {
      LANG_EN,
      LANG_JA,
    };

    return lang;
  }

  // Coerce a legacy regional `lang` ('en-US' / 'en-GB') to 'en' before
  // validation so saving a doc loaded from a pre-existing row never trips the
  // tightened ['en','ja'] enum. Self-healing: the row is normalised on its
  // next save, no separate data migration required.
  userSchema.pre('validate', async function () {
    if (this.lang && LEGACY_LANGS.includes(this.lang)) {
      this.lang = LANG_EN;
    }
  });

  userSchema.methods.isPasswordSet = function () {
    if (this.password) {
      return true;
    }
    return false;
  };

  userSchema.methods.isPasswordValid = function (password) {
    debug('Password check - stored hash format:', isBcryptHash(this.password) ? 'bcrypt' : 'legacy SHA-256');

    // Check if stored password is a bcrypt hash
    if (isBcryptHash(this.password)) {
      return bcrypt.compareSync(password, this.password);
    }

    // Fall back to legacy SHA-256 verification for backward compatibility
    const inputHash = generatePasswordLegacy(password);
    debug('Password check - PASSWORD_SEED exists:', !!crowi.env.PASSWORD_SEED);
    return this.password == inputHash;
  };

  userSchema.methods.setPassword = function (password) {
    // Always use bcrypt for new passwords
    this.password = generatePasswordHash(password);
    debug('Password set using bcrypt');
    return this;
  };

  userSchema.methods.isEmailSet = function () {
    if (this.email) {
      return true;
    }
    return false;
  };

  // mongoose 7 dropped the callback form of Document#save(). These public
  // model methods keep their `(err, userData)` callback signature for the
  // handler call sites; only the internal save is switched to the promise
  // form, with this bridge forwarding resolution/rejection to the callback.
  // `doc` is typed by the schema-method `this`, which mongoose 8 hydrates to
  // a richer type than the bare `UserDocument`, so accept any saveable doc.
  function bridgeSave(saving: Promise<unknown>, fallback: unknown, callback: (err: Error | null, userData: UserDocument) => void): void {
    saving.then(
      (userData) => callback(null, userData as UserDocument),
      // On a save failure there is no saved document; the legacy callback
      // form also surfaced the in-memory doc, so forward it as the error case.
      (err) => callback(err as Error, fallback as UserDocument),
    );
  }

  userSchema.methods.updatePassword = function (password, callback) {
    this.setPassword(password);
    bridgeSave(this.save(), this, callback);
  };

  userSchema.methods.updateImage = function (image, callback) {
    this.image = image;
    bridgeSave(this.save(), this, callback);
  };

  userSchema.methods.updateEmail = async function (email) {
    // A conditional update skips `pre('save')`, so the reserved address is refused here, before any counter moves.
    if (isReservedAccountEmail(email)) throw new ReservedIdentityError();
    return User.findOneAndUpdate(
      { _id: this._id },
      // Nobody has confirmed an address an admin typed.
      { $set: { email, emailConfirmedAt: null }, $inc: { authVersion: 1, passwordResetGeneration: 1, mfaFenceVersion: 1 } },
      { returnDocument: 'after' },
    ).exec();
  };

  userSchema.methods.updateNameAndEmail = function (name, email) {
    this.name = name;
    this.email = email;
    return this.save();
  };

  userSchema.methods.deleteImage = function (callback) {
    return this.updateImage(null, callback);
  };

  userSchema.methods.updateGoogleId = function (googleId) {
    this.googleId = googleId;
    return this.save();
  };

  userSchema.methods.deleteGoogleId = function () {
    return this.updateGoogleId(null);
  };

  userSchema.methods.updateGitHubId = function (githubId) {
    this.githubId = githubId;
    return this.save();
  };

  userSchema.methods.deleteGitHubId = function () {
    return this.updateGitHubId(null);
  };

  userSchema.methods.activateInvitedUser = function (username, name, password, callback) {
    if (isReservedAccountEmail(this.email)) return callback(new ReservedIdentityError(), this as unknown as UserDocument);
    this.setPassword(password);
    this.name = name;
    this.username = username;
    this.status = STATUS_ACTIVE;
    // Clicking the invite link proves control of the email address.
    this.emailConfirmedAt = new Date();
    this.save().then(
      (userData) => {
        userEvent.emit('activated', userData);
        return callback(null, userData);
      },
      (err) => callback(err as Error, this as unknown as UserDocument),
    );
  };

  userSchema.methods.removeFromAdmin = function (callback) {
    debug('removeFromAdmin %s', this._id);
    this.admin = false;
    bridgeSave(this.save(), this, callback);
  };

  userSchema.methods.makeAdmin = function (callback) {
    debug('makeAdmin %s', this._id);
    this.admin = true;
    bridgeSave(this.save(), this, callback);
  };

  // A conditional update skips the `pre('save')` marker hook, so each activating path records the marker first.
  async function activateIf(userId: Types.ObjectId | string, filter: Record<string, unknown>, update: Record<string, unknown>): Promise<UserDocument | null> {
    await crowi.model('UserActivation').ensurePendingMarker(userId);
    const activated = await User.findOneAndUpdate({ _id: userId, ...filter }, update, { returnDocument: 'after' });
    if (activated) userEvent.emit('activated', activated);
    return activated;
  }

  userSchema.methods.statusActivate = function (callback) {
    debug('statusActivate %s', this._id);
    const self = this as unknown as UserDocument;
    // Before the activation marker: an imported person with the placeholder address stays untouched.
    if (requiresImportEmailSetup(self)) return callback(new ImportEmailSetupRequiredError(), self);
    // The generation bump ends any activation link still pending. An account that is already active is left as it is.
    activateIf(
      this._id,
      { status: { $ne: STATUS_ACTIVE }, $nor: [{ importProvenance: { $exists: true }, email: RESERVED_ACCOUNT_EMAIL_PATTERN }] },
      { $set: { status: STATUS_ACTIVE }, $inc: { activationGeneration: 1 } },
    )
      .then(async (activated) => {
        const current = (activated ?? (await User.findById(this._id))) as UserDocument;
        if (!activated && current && current.status !== STATUS_ACTIVE && requiresImportEmailSetup(current)) {
          return callback(new ImportEmailSetupRequiredError(), current);
        }
        return callback(null, current);
      })
      .catch((err) => callback(err as Error, self));
  };

  userSchema.statics.activateRegisteredUser = async function ({ userId, email, activationGeneration }, now) {
    if (isReservedAccountEmail(email)) return null;
    return activateIf(
      userId,
      {
        email,
        status: STATUS_REGISTERED,
        emailConfirmedAt: null,
        // Accounts written before the counter existed carry none, which is the generation their links carry.
        activationGeneration: activationGeneration === 0 ? { $in: [0, null] } : activationGeneration,
      },
      { $set: { status: STATUS_ACTIVE, emailConfirmedAt: now }, $inc: { activationGeneration: 1 } },
    );
  };

  userSchema.statics.acceptInvitedUser = async function ({ userId, username, name, passwordHash, lang }, now) {
    // Read before `activateIf` records its marker: an invitation to a reserved address is never accepted.
    const invited = await User.findById(userId).select('email').lean<{ email?: string } | null>();
    if (invited && isReservedAccountEmail(invited.email)) return null;
    // Clicking the invite link proves control of the email address.
    const set = { status: STATUS_ACTIVE, username, name, password: passwordHash, emailConfirmedAt: now, ...(lang ? { lang } : {}) };
    return activateIf(userId, { status: STATUS_INVITED }, { $set: set });
  };

  // One update each, so a sign-in or a registration that read the account before cannot write after it. A conditional
  // update skips the `pre('save')` marker hook, so the marker is recorded first.
  async function endAccount(userId: Types.ObjectId, update: PipelineStage.Set['$set'], unset: string[] = []): Promise<UserDocument> {
    await crowi.model('UserActivation').ensurePendingMarker(userId);
    const updated = await User.findOneAndUpdate({ _id: userId }, [{ $set: update }, ...(unset.length > 0 ? [{ $unset: unset }] : [])], {
      returnDocument: 'after',
      updatePipeline: true,
    });
    if (!updated) throw new Error('user no longer exists');
    return updated;
  }

  userSchema.methods.statusSuspend = function (callback) {
    debug('statusSuspend %s', this._id);
    const update = {
      status: STATUS_SUSPENDED,
      // migrate old data
      email: { $ifNull: ['$email', '-'] },
      name: { $ifNull: ['$name', { $literal: `-${Date.now()}` }] },
      username: { $ifNull: ['$username', '-'] },
      authVersion: nextCounter('authVersion'),
      mfaFenceVersion: nextCounter('mfaFenceVersion'),
    };
    bridgeSave(endAccount(this._id, update), this, callback);
  };

  userSchema.methods.statusDelete = function (callback) {
    debug('statusDelete %s', this._id);
    // Tombstone the identity: discard the original username / email and write
    // per-id sentinels so the plain unique indexes free the name for re-use and
    // never collide this departed user against a living one (Phase 5 tombstone
    // approach). The former fixed `deleted@deleted` email collided across every
    // deleted user under a plain unique index.
    const tombstone = tombstoneIdentity(this._id);
    const update = {
      status: STATUS_DELETED,
      password: { $literal: '' },
      username: { $literal: tombstone.username },
      email: { $literal: tombstone.email },
      googleId: null,
      image: null,
      authVersion: nextCounter('authVersion'),
      mfaFenceVersion: nextCounter('mfaFenceVersion'),
      passwordResetGeneration: nextCounter('passwordResetGeneration'),
      activationGeneration: nextCounter('activationGeneration'),
      apiCredentialVersion: NEXT_API_CREDENTIAL_VERSION,
      mfaChallenges: [],
      mfaAttempts: MFA_NO_ATTEMPTS,
      lastUsedTotpStep: null,
    };
    bridgeSave(endAccount(this._id, update, ['mfa.totp', 'mfa.passkeys', 'mfa.passkeyUserHandle']), this, callback);
  };

  userSchema.methods.populateSecrets = async function () {
    return User.findById(this._id, '+password').exec();
  };

  userSchema.statics.getLanguageLabels = getLanguageLabels;
  userSchema.statics.getUserStatusLabels = function () {
    const userStatus = {};
    userStatus[STATUS_REGISTERED] = '承認待ち';
    userStatus[STATUS_ACTIVE] = 'Active';
    userStatus[STATUS_SUSPENDED] = 'Suspended';
    userStatus[STATUS_DELETED] = 'Deleted';
    userStatus[STATUS_INVITED] = '招待済み';

    return userStatus;
  };

  userSchema.statics.isEmailValid = function (email) {
    if (isReservedAccountEmail(email)) return false;
    const config = crowi.getConfig();
    const whitelist = config.crowi['security:registrationWhiteList'];

    if (!Array.isArray(whitelist) || whitelist.length === 0) {
      return true;
    }

    const target = String(email ?? '')
      .trim()
      .toLowerCase();
    if (target.length === 0) return false;

    // Each whitelist entry is matched as a literal (no regex), case-insensitively:
    //   - 'admin@example.com'  → exact full-address match
    //   - '@example.com'       → any local-part at that domain
    //   - 'example.com'        → that domain or any subdomain of it
    // This replaces the legacy `new RegExp(entry + '$')`, which left entries
    // unanchored at the start (so 'example.com' also matched 'notexample.com'),
    // unescaped (metachars like '.' matched any char; a bad entry threw), and
    // case-sensitive.
    return whitelist.some(function (allowedEmail) {
      const entry = String(allowedEmail ?? '')
        .trim()
        .toLowerCase();
      if (entry.length === 0) return false;
      if (entry.startsWith('@')) return target.endsWith(entry);
      if (entry.includes('@')) return target === entry;
      return target.endsWith(`@${entry}`) || target.endsWith(`.${entry}`);
    });
  };

  userSchema.statics.isGitHubAccountValid = function (organizations) {
    const config = crowi.getConfig();
    const org = config.crowi['github:organization'];

    const orgs = organizations || [];

    return !org || orgs.includes(org);
  };

  userSchema.statics.findUsers = function (options, callback) {
    const sort = options.sort || { status: 1, createdAt: 1 };

    // mongoose 7 dropped Query#exec(callback); bridge the promise to the
    // existing callback signature.
    this.find()
      .sort(sort)
      .skip(options.skip || 0)
      .limit(options.limit || 21)
      .exec()
      .then(
        (userData) => callback(null, userData),
        (err) => callback(err as Error, []),
      );
  };

  userSchema.statics.findAllUsers = function (options = {}) {
    const sort = options.sort || { createdAt: -1 };
    let status = options.status || [STATUS_ACTIVE, STATUS_SUSPENDED];
    const fields = options.fields;

    if (!Array.isArray(status)) {
      status = [status];
    }

    return User.find()
      .or(
        status.map((s) => {
          return { status: s };
        }),
      )
      .select(fields)
      .sort(sort)
      .exec();
  };

  userSchema.statics.findUsersByIds = function (ids, options = {}) {
    const sort = options.sort || { createdAt: -1 };
    const status = options.status || STATUS_ACTIVE;
    const fields = options.fields;

    return User.find({ _id: { $in: ids }, status: status })
      .select(fields)
      .sort(sort)
      .exec();
  };

  userSchema.statics.findAdmins = function (callback) {
    this.find({ admin: true })
      .exec()
      .then(
        (admins) => {
          debug('findAdmins: %d', admins.length);
          callback(null, admins);
        },
        (err) => callback(err as Error, []),
      );
  };

  userSchema.statics.findUsersWithPagination = function (options, query, callback) {
    const sort = options.sort || { status: 1, username: 1, createdAt: 1 };

    // mongoose-paginate-v2 returns a promise; the callback form was removed.
    // Result fields totalDocs/totalPages replace mongoose-paginate's
    // total/pages — callers that need the legacy names absorb the rename.
    this.paginate(query, {
      page: options.page || 1,
      limit: options.limit || PAGE_ITEMS,
      sort,
      // Drop secret fields at the Mongo layer instead of stripping them
      // client-side via toUserPublic. Saves bandwidth between Mongo and
      // Node and ensures no admin handler accidentally leaks a hash.
      select: '-password -googleId -githubId',
    }).then(
      (result) => callback(null, result),
      (err) => {
        debug('Error on pagination:', err);
        return callback(err, null);
      },
    );
  };

  userSchema.statics.findUsersByPartOfEmail = function (emailPart, options) {
    const status = options.status || null;
    const emailPartRegExp = new RegExp(emailPart.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'));

    const query = User.find({ email: emailPartRegExp });

    if (status) {
      query.and({ status } as any);
    }

    return query.limit(PAGE_ITEMS + 1).exec();
  };

  userSchema.statics.findUserByUsername = function (username) {
    return User.findOne({ username }).exec();
  };

  userSchema.statics.findUserByGoogleId = function (googleId) {
    return User.findOne({ googleId }).exec();
  };

  userSchema.statics.findUserByGitHubId = function (githubId) {
    return User.findOne({ githubId }).exec();
  };

  userSchema.statics.findUserByEmail = function (email) {
    return User.findOne({ email }).exec();
  };

  userSchema.statics.findUserByEmailAndPassword = async function (email, password) {
    // First, try to find user by email and legacy SHA-256 hash (for backward compatibility)
    const hashedPasswordLegacy = generatePasswordLegacy(password);
    let user = await User.findOne({ email, password: hashedPasswordLegacy }).select('+password').exec();

    if (user) {
      debug('User found with legacy SHA-256 password');
      return user;
    }

    // If not found, find user by email and verify bcrypt password
    user = await User.findOne({ email }).select('+password').exec();
    if (user && user.password && isBcryptHash(user.password)) {
      const isValid = bcrypt.compareSync(password, user.password);
      if (isValid) {
        debug('User found with bcrypt password');
        return user;
      }
    }

    return null;
  };

  userSchema.statics.isRegisterableUsername = async function (username, callback) {
    // Reject a syntactically non-conforming username as unusable without
    // touching the DB (feature-username-validation-contract AC-3).
    if (!UsernameSchema.safeParse(username).success) {
      return callback(false);
    }

    const userData = await User.findOne({ username });
    if (userData) {
      return callback(false);
    }

    return callback(true);
  };

  userSchema.statics.isRegisterable = async function (email, username, callback) {
    // A syntactically non-conforming username makes the whole registration
    // attempt unusable without any DB query — neither the username nor the
    // email lookup runs (feature-username-validation-contract AC-3).
    if (!UsernameSchema.safeParse(username).success) {
      return callback(false, { username: false });
    }
    if (isReservedAccountEmail(email)) return callback(false, { email: false, username: true });

    let emailUsable = true;
    let usernameUsable = true;

    const usernameUserData = await User.findOne({ username });
    if (usernameUserData) {
      usernameUsable = false;
    }

    const emailUserData = await User.findOne({ email });
    if (emailUserData) {
      emailUsable = false;
    }

    if (!emailUsable || !usernameUsable) {
      return callback(false, { email: emailUsable, username: usernameUsable });
    }

    return callback(true, {});
  };

  userSchema.statics.removeCompletelyById = function (id, callback) {
    // mongoose 7 dropped findById(cb) and Document#remove(); use the promise
    // form + deleteOne(). The public (err, 1|null) callback is preserved.
    User.findById(id)
      .then((userData) => {
        if (!userData) {
          return callback(null, null);
        }

        debug('removeCompletelyById %s', userData._id);
        // 物理削除可能なのは、招待中ユーザーのみ
        // 利用を一度開始したユーザーは論理削除のみ可能
        if (userData.status !== STATUS_INVITED) {
          return callback(new Error('Cannot remove completely the user whoes status is not INVITED'), null);
        }

        return userData.deleteOne().then(
          () => callback(null, 1),
          (err) => callback(err as Error, null),
        );
      })
      .catch((err) => callback(err as Error, null));
  };

  /**
   * Issue a fresh invite token and send the invitation email for `user`.
   *
   * Shared by the initial invitation (`createUsersByInvitation`) and the
   * admin "resend invite" action so the token issuance + invite-link
   * assembly + `mailer.send('invite')` live in exactly one place. The
   * token is a stateless JWT (`util/mail-token.ts`, TTL 7 days, not stored
   * in the DB), so a resend simply signs a new token — no old-token
   * invalidation is needed; the accept handler's status check rejects a
   * second acceptance.
   *
   * Throws on a send failure. Callers that must not abort their wider
   * operation (the batch invite, where one bad address must not stop the
   * rest) wrap this in try/catch; the resend handler lets the throw
   * surface so it can be mapped to a 5xx.
   */
  userSchema.statics.sendInvitationMail = async function (user: UserDocument): Promise<void> {
    // Before a token or a link exists for an address nobody can receive mail at.
    if (isReservedAccountEmail(user.email)) throw new ReservedIdentityError();
    const mailer = crowi.getMailer();
    const mailTokenUtil = createMailTokenUtil();
    // Absolute base for the invite link (CLIENT_URL).
    const baseUrl = crowi.getBaseUrl() || '';
    // Token-based invite link — no plaintext password is ever emailed; the
    // invitee sets their own credentials on accept.
    const { token } = mailTokenUtil.signMailToken({
      purpose: 'invite',
      userId: user._id.toString(),
      email: user.email,
    });
    const inviteUrl = `${baseUrl}/invite/accept?token=${token}`;

    await mailer.send({
      to: user.email,
      htmlTemplate: 'invite',
      vars: { ...mailer.brandVars(), inviteUrl, email: user.email },
    });
  };

  userSchema.statics.createUsersByInvitation = function (emailList, callback) {
    const createdUserList: {
      email: string;
      password: string | null;
      user: UserDocument | null;
    }[] = [];
    const config = crowi.getConfig();

    if (!Array.isArray(emailList)) {
      debug('emailList is not array');
    }

    // Each email's lookup/save never rejects — a failure is recorded as a
    // row, not thrown, so one bad email can't abort the whole batch. The
    // outer function itself stays non-async and returns undefined
    // synchronously (as `async.each` left it): `callback` fires later, from
    // this `.then()`, once every row has settled.
    Promise.all(
      emailList.map((rawEmail) => {
        const newUser = new User();
        let password;
        const email = rawEmail.trim();

        // Refused before any credential or mail is made for it.
        if (isReservedAccountEmail(email)) {
          createdUserList.push({ email, password: null, user: null });
          return Promise.resolve();
        }

        // email check
        // TODO: 削除済みはチェック対象から外そう〜
        return User.findOne({ email })
          .then((user) => {
            // The user is exists
            if (user) {
              createdUserList.push({ email, password: null, user: null });
              return;
            }

            password = generateRandomTempPassword();

            newUser.email = email;
            newUser.setPassword(password);
            newUser.createdAt = Date.now() as any;
            newUser.status = STATUS_INVITED;

            return newUser.save().then(
              (saved) => {
                createdUserList.push({ email, password, user: saved });
                debug('saved invited user %s', saved._id);
              },
              () => {
                createdUserList.push({ email, password: null, user: null });
                debug('invite: save failed');
              },
            );
          })
          .catch(() => {
            createdUserList.push({ email, password: null, user: null });
            debug('invite: lookup failed');
          });
      }),
    ).then(() => {
      // Fire-and-forget: `callback` below fires right after the sends are
      // started, not after they finish — the invite API has never waited
      // on SMTP. `trackSideEffect` lets the test harness's
      // `drainSideEffects()` still settle it before teardown instead of
      // leaking into the next test.
      crowi.trackSideEffect(
        (async () => {
          let failed = 0;
          let total = 0;
          // One at a time: mail providers reject bursts of connections or requests, and those invitations never arrive.
          for (const item of createdUserList) {
            // Skip rows that already existed or failed to save.
            if (!item.user) continue;
            total += 1;
            // Token issuance + invite-link assembly + send is shared with
            // the admin "resend invite" action via `sendInvitationMail`.
            // A send failure must not abort the batch — log and continue
            // so the remaining invitations still go out.
            try {
              await User.sendInvitationMail(item.user);
              debug('completed to send invitation %s', item.user._id);
            } catch {
              failed += 1;
              debug('invite: mail failed %s', item.user._id);
            }
          }
          if (failed > 0) createLogger('crowi:models:user').warn('failed to send invitation emails', { failed, total });
          debug('Sending invitation email completed.');
        })(),
      );

      // Log only counts, never the address or the plaintext `password` the caller still gets back in `createdUserList`.
      debug('invited %d of %d', createdUserList.filter((item) => item.user).length, createdUserList.length);
      callback(null, createdUserList);
    });
  };

  userSchema.statics.createUserByEmailAndPassword = function (name, username, email, password, lang, callback) {
    // Before the activation marker and the save.
    if (isReservedAccountEmail(email)) return callback(new ReservedIdentityError(), null);
    const newUser = new User();

    newUser.name = name;
    newUser.username = username;
    newUser.email = email;
    newUser.setPassword(password);
    newUser.lang = lang;
    newUser.createdAt = Date.now() as any;
    newUser.status = decideUserStatusOnRegistration();

    // S-1: an account registered straight into ACTIVE records its activation marker before it is saved.
    const markerFirst = newUser.status === STATUS_ACTIVE ? crowi.model('UserActivation').ensurePendingMarker(newUser._id) : Promise.resolve();

    // mongoose 7 dropped Document#save(callback); bridge the promise.
    markerFirst
      .then(() => newUser.save())
      .then(
        (userData) => {
          if (userData.status == STATUS_ACTIVE) {
            userEvent.emit('activated', userData);
          }
          return callback(null, userData);
        },
        (err) => callback(err as Error, null),
      );
  };

  userSchema.statics.createUserPictureFilePath = function (user, ext) {
    ext = '.' + ext;

    return 'user/' + user._id + ext;
  };

  userSchema.statics.getUsernameByPath = function (path) {
    let username = null;
    let m;
    if ((m = path.match(/^\/user\/([^/]+)\/?/))) {
      username = m[1];
    }

    return username;
  };

  const User = model<UserDocument, UserModel>('User', userSchema);

  // 静的プロパティをスキーマではなくモデルに直接割り当て
  User.STATUS_REGISTERED = STATUS_REGISTERED;
  User.STATUS_ACTIVE = STATUS_ACTIVE;
  User.STATUS_SUSPENDED = STATUS_SUSPENDED;
  User.STATUS_DELETED = STATUS_DELETED;
  User.STATUS_INVITED = STATUS_INVITED;
  User.PAGE_ITEMS = PAGE_ITEMS;

  User.LANG_EN = LANG_EN;
  User.LANG_JA = LANG_JA;

  User.THEME_SYSTEM = THEME_SYSTEM;
  User.THEME_LIGHT = THEME_LIGHT;
  User.THEME_DARK = THEME_DARK;

  return User;
};

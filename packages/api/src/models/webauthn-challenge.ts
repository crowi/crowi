/**
 * Short-lived WebAuthn state: anonymous sign-in challenges, the one registration
 * intent an account may hold, and fixed-window rate counts. Every read compares
 * `expiresAt` itself; the TTL index only cleans up.
 */
import { type Model, model, Schema, type Types } from 'mongoose';
import type Crowi from 'src/crowi';

export type RegistrationPhase = 'proof' | 'proving' | 'authorized' | 'completing';

export interface AuthenticationChallengeRecord {
  /** SHA-256 hex of the pending token. */
  _id: string;
  kind: 'authentication';
  challenge: string;
  bindingHash: string;
  rpId: string;
  origin: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface RegistrationIntentRecord {
  /** `registration:<userId>`, so an account holds one intent. */
  _id: string;
  kind: 'registration';
  /** SHA-256 hex of the intent token. */
  intentId: string;
  phase: RegistrationPhase;
  userId: Types.ObjectId;
  sessionAuthTime: number | null;
  sessionAmr: string[];
  authVersion: number;
  mfaFenceVersion: number;
  bindingHash: string;
  rpId: string;
  origin: string;
  createdAt: Date;
  expiresAt: Date;
  proofChallenge?: string;
  registrationChallenge?: string;
  authorizationHash?: string;
  excludedIds?: string[];
  userHandle?: string;
}

export interface BudgetRecord {
  /** `budget:<scope>:<subjectHash>:<windowStartEpoch>` */
  _id: string;
  kind: 'budget';
  count: number;
  expiresAt: Date;
}

export type WebAuthnChallengeRecord = AuthenticationChallengeRecord | RegistrationIntentRecord | BudgetRecord;

/** The stored shape: every field of every kind, optional. */
type WebAuthnChallengeRow = { _id: string; kind: WebAuthnChallengeRecord['kind']; expiresAt: Date } & Partial<
  Omit<AuthenticationChallengeRecord, '_id' | 'kind' | 'expiresAt'> &
    Omit<RegistrationIntentRecord, '_id' | 'kind' | 'expiresAt'> &
    Omit<BudgetRecord, '_id' | 'kind' | 'expiresAt'>
>;

export type WebAuthnChallengeModel = Model<WebAuthnChallengeRow>;

const schema = new Schema<WebAuthnChallengeRow>(
  {
    _id: { type: String, required: true },
    kind: { type: String, required: true },
    challenge: { type: String },
    bindingHash: { type: String },
    rpId: { type: String },
    origin: { type: String },
    createdAt: { type: Date },
    expiresAt: { type: Date, required: true },
    intentId: { type: String },
    phase: { type: String },
    userId: { type: Schema.Types.ObjectId },
    sessionAuthTime: { type: Number },
    sessionAmr: { type: [String], default: undefined },
    authVersion: { type: Number },
    mfaFenceVersion: { type: Number },
    proofChallenge: { type: String },
    registrationChallenge: { type: String },
    authorizationHash: { type: String },
    excludedIds: { type: [String], default: undefined },
    userHandle: { type: String },
    count: { type: Number },
  },
  { collection: 'webauthnchallenges', versionKey: false },
);

/** Index spec shared by the schema and the `user-passkey-indexes` migration. */
export const WEBAUTHN_CHALLENGE_TTL_INDEX = [{ expiresAt: 1 }, { name: 'expiresAt_1', expireAfterSeconds: 0 }] as const;
schema.index(...WEBAUTHN_CHALLENGE_TTL_INDEX);

let compiled: WebAuthnChallengeModel | undefined;

export default function webAuthnChallengeModel(_crowi: Crowi): WebAuthnChallengeModel {
  compiled ??= model<WebAuthnChallengeRow>('WebAuthnChallenge', schema);
  return compiled;
}

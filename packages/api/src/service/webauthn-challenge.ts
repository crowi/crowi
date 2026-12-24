/**
 * The atomic store behind the passkey ceremonies. Every transition is one
 * conditional write of one document, so it holds on a standalone MongoDB,
 * across replicas and without Redis. Tokens are stored as hashes only.
 */
import crypto from 'node:crypto';

import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { MFA_CHALLENGE_TTL_MS } from 'src/models/user-authentication-state';
import type { RegistrationIntentRecord, RegistrationPhase, WebAuthnChallengeModel } from 'src/models/webauthn-challenge';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import { sha256hex } from './mfa-challenge';

export const PASSKEY_CHALLENGE_TTL_MS = MFA_CHALLENGE_TTL_MS;
export const PASSKEY_BUDGET_WINDOW_MS = 5 * 60 * 1000;

const model = (crowi: Crowi) => crowi.model('WebAuthnChallenge') as WebAuthnChallengeModel;

export const newPasskeyToken = (): string => crypto.randomBytes(32).toString('base64url');

export const registrationKey = (userId: Types.ObjectId | string): string => `registration:${userId}`;

export async function issueAuthenticationChallenge(
  crowi: Crowi,
  input: { challenge: string; bindingSecret: string; rpId: string; origin: string; now: Date },
): Promise<{ token: string; expiresIn: number }> {
  const token = newPasskeyToken();
  await model(crowi).create({
    _id: sha256hex(token),
    kind: 'authentication',
    challenge: input.challenge,
    bindingHash: sha256hex(input.bindingSecret),
    rpId: input.rpId,
    origin: input.origin,
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + PASSKEY_CHALLENGE_TTL_MS),
  });
  return { token, expiresIn: PASSKEY_CHALLENGE_TTL_MS / 1000 };
}

/** Spends the challenge whatever happens next; a failed verification does not restore it. */
export async function consumeAuthenticationChallenge(
  crowi: Crowi,
  input: { token: string; bindingSecret: string; rpId: string; origin: string; now: Date },
): Promise<{ challenge: string } | null> {
  const row = await model(crowi)
    .findOneAndDelete({
      _id: sha256hex(input.token),
      kind: 'authentication',
      bindingHash: sha256hex(input.bindingSecret),
      rpId: input.rpId,
      origin: input.origin,
      expiresAt: { $gt: input.now },
    })
    .lean();
  return row?.challenge ? { challenge: row.challenge } : null;
}

export type NewRegistrationIntent = Pick<
  RegistrationIntentRecord,
  'userId' | 'sessionAuthTime' | 'sessionAmr' | 'authVersion' | 'mfaFenceVersion' | 'bindingHash' | 'rpId' | 'origin' | 'proofChallenge'
>;

/**
 * Takes the account's one slot: free, expired, waiting for the proof, or
 * authorized in this same browser (so a reloaded page can start over). A slot
 * being verified is left alone, and so is one another browser got authorized:
 * finishing there afterwards would overwrite the new key in the authenticator
 * with a registration the wiki refuses, leaving a listed key that cannot sign in.
 */
export async function beginRegistrationIntent(
  crowi: Crowi,
  input: NewRegistrationIntent & { now: Date },
): Promise<{ ok: true; intentToken: string; expiresIn: number } | { ok: false; reason: 'active' }> {
  const { now, ...intent } = input;
  const intentToken = newPasskeyToken();
  const key = registrationKey(intent.userId);
  const row = {
    _id: key,
    kind: 'registration' as const,
    intentId: sha256hex(intentToken),
    phase: 'proof' as const,
    createdAt: now,
    expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS),
    ...intent,
  };
  try {
    const replaceable = [{ expiresAt: { $lte: now } }, { phase: 'proof' as const }, { phase: 'authorized' as const, bindingHash: intent.bindingHash }];
    await model(crowi).replaceOne({ _id: key, $or: replaceable }, row, { upsert: true });
  } catch (error) {
    // The slot exists but did not match the filter, so the upsert tried to insert it again.
    if (isDuplicateKeyError(error)) return { ok: false, reason: 'active' };
    throw error;
  }
  return { ok: true, intentToken, expiresIn: PASSKEY_CHALLENGE_TTL_MS / 1000 };
}

export async function readRegistrationIntent(crowi: Crowi, userId: Types.ObjectId): Promise<RegistrationIntentRecord | null> {
  return (await model(crowi).findById(registrationKey(userId)).lean()) as RegistrationIntentRecord | null;
}

/** The fields a later request must still match, all in the transition's own filter. */
export interface IntentMatch {
  userId: Types.ObjectId;
  intentId: string;
  now: Date;
  bindingHash?: string;
  authorizationHash?: string;
  authVersion?: number;
  mfaFenceVersion?: number;
  sessionAuthTime?: number | null;
  sessionAmr?: string[];
  rpId?: string;
  origin?: string;
}

export async function transitionRegistrationIntent(
  crowi: Crowi,
  input: IntentMatch & { from: RegistrationPhase; to: RegistrationPhase; set?: Partial<RegistrationIntentRecord> },
): Promise<RegistrationIntentRecord | null> {
  const { userId, now, from, to, set, sessionAmr, ...match } = input;
  const amr = sessionAmr === undefined ? {} : { $expr: { $setEquals: [{ $ifNull: ['$sessionAmr', []] }, { $literal: sessionAmr }] } };
  const filter = Object.fromEntries(Object.entries(match).filter(([, value]) => value !== undefined));
  const row = await model(crowi)
    .findOneAndUpdate(
      { _id: registrationKey(userId), phase: from, expiresAt: { $gt: now }, ...filter, ...amr },
      { $set: { phase: to, ...set } },
      { returnDocument: 'after' },
    )
    .lean();
  return row as RegistrationIntentRecord | null;
}

/** Deletes the slot only while it still is this intent, so a late request never removes a newer one. */
export async function releaseRegistrationIntent(
  crowi: Crowi,
  input: { userId: Types.ObjectId; intentId: string; phases?: RegistrationPhase[] },
): Promise<boolean> {
  const deleted = await model(crowi).deleteOne({
    _id: registrationKey(input.userId),
    intentId: input.intentId,
    ...(input.phases ? { phase: { $in: input.phases } } : {}),
  });
  return deleted.deletedCount > 0;
}

export type PasskeyBudgetScope =
  | 'options-global'
  | 'options-browser'
  | 'options-ip'
  | 'verify-global'
  | 'verify-browser'
  | 'verify-ip'
  | 'register-start'
  | 'register-authorize'
  | 'register-finish'
  | 'manage';

export const PASSKEY_BUDGETS: Record<PasskeyBudgetScope, number> = {
  'options-global': 3000,
  'options-browser': 20,
  'options-ip': 500,
  'verify-global': 3000,
  'verify-browser': 30,
  'verify-ip': 500,
  'register-start': 20,
  'register-authorize': 10,
  'register-finish': 20,
  manage: 30,
};

/** Spends one of a fixed five-minute window's attempts. Spent attempts are never refunded. */
export async function spendPasskeyBudget(
  crowi: Crowi,
  input: { scope: PasskeyBudgetScope; subject: string; now: Date },
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  const { scope, subject, now } = input;
  const cap = PASSKEY_BUDGETS[scope];
  const windowStart = Math.floor(now.getTime() / PASSKEY_BUDGET_WINDOW_MS) * PASSKEY_BUDGET_WINDOW_MS;
  const windowEnd = windowStart + PASSKEY_BUDGET_WINDOW_MS;
  const id = `budget:${scope}:${sha256hex(subject)}:${windowStart}`;
  const Model = model(crowi);
  try {
    await Model.updateOne(
      { _id: id, count: { $lt: cap } },
      { $inc: { count: 1 }, $setOnInsert: { kind: 'budget', expiresAt: new Date(windowEnd + PASSKEY_BUDGET_WINDOW_MS) } },
      { upsert: true },
    );
    return { ok: true };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    // Either the window is full, or another request inserted the row first.
    const retried = await Model.updateOne({ _id: id, count: { $lt: cap } }, { $inc: { count: 1 } });
    if (retried.matchedCount > 0) return { ok: true };
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((windowEnd - now.getTime()) / 1000)) };
  }
}

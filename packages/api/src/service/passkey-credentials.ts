/**
 * The passkeys of an account: verifying an assertion, adding one after the owner
 * confirmed, and managing them. Every change to `users` is one conditional
 * update naming the generations it was authorized against, so a password
 * change, suspension or recovery in between leaves it writing nothing.
 */
import crypto from 'node:crypto';

import {
  PASSKEY_MAX_CREDENTIAL_ID_BYTES,
  type PasskeyAuthenticationResponse,
  type PasskeyRegistrationAuthorizeRequest,
  type PasskeyRegistrationOptions,
  type PasskeyRegistrationResponse,
  type PasskeySummary,
} from '@crowi/api-contract';
import {
  type AuthenticationResponseJSON,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import type { Types } from 'mongoose';
import { wouldRemoveLastSignInMethod } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { checkSelfServiceFactor } from 'src/hono/handlers/_helpers/two-factor-factor';
import type { UserDocument } from 'src/models/user';
import { MAX_PASSKEYS, type PasskeyCredential, versionMatch } from 'src/models/user-authentication-state';
import type { RegistrationIntentRecord } from 'src/models/webauthn-challenge';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { sha256hex } from './mfa-challenge';
import { spendSecondFactor } from './mfa-enrollment';
import { isPasskeyEligible } from './passkey-capability';
import { appendPasskeyEvent } from './passkey-notice';
import { loadSelfServiceUser, resolveInstanceDisplayName } from './two-factor-self-service';
import { newPasskeyToken, releaseRegistrationIntent, transitionRegistrationIntent } from './webauthn-challenge';

/** ES256, RS256, EdDSA. Narrowing this later must not stop stored keys from being verified. */
export const PASSKEY_ALGORITHM_IDS = [-7, -257, -8];
export const RECENT_AUTH_MAX_AGE_SECONDS = 5 * 60;
const MAX_PUBLIC_KEY_BYTES = 2048;
const MAX_TRANSPORTS = 8;
const TRANSPORTS: readonly string[] = ['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'];

export type PasskeyFailureCode =
  | 'PASSKEY_INVALID'
  | 'PASSKEY_INTENT_INVALID'
  | 'PASSKEY_NOT_ELIGIBLE'
  | 'PASSKEY_LIMIT_REACHED'
  | 'PASSKEY_DUPLICATE'
  | 'PASSKEY_NOT_FOUND'
  | 'CURRENT_PASSWORD_INVALID'
  | 'TWO_FACTOR_CODE_INVALID'
  | 'TWO_FACTOR_CONFIRMATION_REQUIRED'
  | 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE'
  | 'LAST_SIGN_IN_METHOD_REQUIRED';

export type PasskeyFailure = { ok: false; status: 400 | 404 | 409 | 503; code: PasskeyFailureCode; message: string };

const FAILURES: Record<PasskeyFailureCode, { status: PasskeyFailure['status']; message: string }> = {
  PASSKEY_INVALID: { status: 400, message: 'The passkey could not be verified' },
  PASSKEY_INTENT_INVALID: { status: 409, message: 'The passkey operation is no longer valid' },
  PASSKEY_NOT_ELIGIBLE: { status: 409, message: 'Passkeys are not available for this account' },
  PASSKEY_LIMIT_REACHED: { status: 409, message: 'The passkey limit has been reached' },
  PASSKEY_DUPLICATE: { status: 409, message: 'This passkey is already registered' },
  PASSKEY_NOT_FOUND: { status: 404, message: 'This passkey has already been removed' },
  CURRENT_PASSWORD_INVALID: { status: 400, message: 'The current password is incorrect' },
  TWO_FACTOR_CODE_INVALID: { status: 400, message: 'The verification code is incorrect' },
  TWO_FACTOR_CONFIRMATION_REQUIRED: { status: 409, message: 'Confirm with a two-factor code' },
  TWO_FACTOR_ENCRYPTION_UNAVAILABLE: { status: 503, message: 'Two-factor secret encryption is not available' },
  LAST_SIGN_IN_METHOD_REQUIRED: { status: 409, message: 'This is your only way to sign in, so it cannot be removed' },
};

export const passkeyFailure = (code: PasskeyFailureCode): PasskeyFailure => ({ ok: false, code, ...FAILURES[code] });

type FactorRefusalCode = Extract<Awaited<ReturnType<typeof checkSelfServiceFactor>>, { ok: false }>['body']['error']['code'];

const FACTOR_FAILURES: Record<FactorRefusalCode, PasskeyFailureCode> = {
  TWO_FACTOR_PASSWORD_REQUIRED: 'PASSKEY_NOT_ELIGIBLE',
  CURRENT_PASSWORD_INVALID: 'CURRENT_PASSWORD_INVALID',
  TWO_FACTOR_NOT_ENABLED: 'PASSKEY_INTENT_INVALID',
  TWO_FACTOR_CONFIRMATION_REQUIRED: 'TWO_FACTOR_CONFIRMATION_REQUIRED',
  TWO_FACTOR_ENCRYPTION_UNAVAILABLE: 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE',
  TWO_FACTOR_CODE_INVALID: 'TWO_FACTOR_CODE_INVALID',
};

export const passkeysOf = (user: UserDocument): PasskeyCredential[] => Array.from(user.mfa?.passkeys ?? []);

export function toPasskeySummary(passkey: Pick<PasskeyCredential, 'id' | 'name' | 'rpId' | 'createdAt' | 'lastUsedAt'>, rpId: string): PasskeySummary {
  return {
    id: passkey.id,
    name: passkey.name,
    rpId: passkey.rpId,
    usableHere: passkey.rpId === rpId,
    createdAt: passkey.createdAt.toISOString(),
    lastUsedAt: passkey.lastUsedAt ? passkey.lastUsedAt.toISOString() : null,
  };
}

export const toPasskeySummaries = (user: UserDocument, rpId: string): PasskeySummary[] => passkeysOf(user).map((passkey) => toPasskeySummary(passkey, rpId));

/** A ceremony inside a cross-origin frame is not one this wiki started. */
function isCrossOrigin(clientDataJSON: string): boolean {
  try {
    const clientData = decodeClientDataJSON(clientDataJSON) as { crossOrigin?: unknown; topOrigin?: unknown };
    return clientData.crossOrigin === true || clientData.topOrigin !== undefined;
  } catch {
    return true;
  }
}

const toAssertion = (response: PasskeyAuthenticationResponse): AuthenticationResponseJSON => ({
  id: response.id,
  rawId: response.rawId,
  type: 'public-key',
  response: {
    clientDataJSON: response.response.clientDataJSON,
    authenticatorData: response.response.authenticatorData,
    signature: response.response.signature,
    userHandle: response.response.userHandle,
  },
  clientExtensionResults: {},
});

const toAttestation = (response: PasskeyRegistrationResponse): RegistrationResponseJSON => ({
  id: response.id,
  rawId: response.rawId,
  type: 'public-key',
  response: {
    clientDataJSON: response.response.clientDataJSON,
    attestationObject: response.response.attestationObject,
    transports: response.response.transports?.filter((transport) => TRANSPORTS.includes(transport)) as RegistrationResponseJSON['response']['transports'],
  },
  clientExtensionResults: {},
});

export interface VerifyPasskeyAssertionInput {
  response: PasskeyAuthenticationResponse;
  challenge: string;
  rpId: string;
  origin: string;
  /** Registration proof only: the key must belong to this account at these generations. */
  expectedUserId?: Types.ObjectId;
  authVersion?: number;
  mfaFenceVersion?: number;
  now: Date;
}

export async function verifyPasskeyAssertion(
  crowi: Crowi,
  input: VerifyPasskeyAssertionInput,
): Promise<{ ok: true; user: UserDocument; verifiedAt: Date } | { ok: false }> {
  const { response, challenge, rpId, origin, expectedUserId, now } = input;
  const User = crowi.model('User');
  // `$type` is what lets the partial unique index serve this lookup instead of a scan of every user.
  const user = await User.findOne({ 'mfa.passkeys.credentialId': { $eq: response.id, $type: 'string' } })
    .select('+password +mfa.passkeys +mfa.passkeyUserHandle')
    .read('primary');
  if (!user) return { ok: false };

  const reject = (rejection: 'verification' | 'counter' | 'conflict') => {
    crowi.trackSideEffect(
      appendPasskeyEvent(crowi, {
        kind: 'passkey.authentication_rejected',
        userId: user._id,
        actorId: null,
        outcome: 'failed',
        metadata: { factor: 'webauthn', rejection, source: 'web' },
      }),
    );
    return { ok: false as const };
  };

  const authVersion = user.authVersion ?? 0;
  const mfaFenceVersion = user.mfaFenceVersion ?? 0;
  if (expectedUserId && !expectedUserId.equals(user._id)) return reject('verification');
  if (input.authVersion !== undefined && input.authVersion !== authVersion) return reject('conflict');
  if (input.mfaFenceVersion !== undefined && input.mfaFenceVersion !== mfaFenceVersion) return reject('conflict');
  if (!isPasskeyEligible(crowi, user)) return reject('verification');

  const passkey = passkeysOf(user).find((candidate) => candidate.credentialId === response.id && candidate.rpId === rpId);
  if (!passkey || response.response.userHandle !== user.mfa?.passkeyUserHandle) return reject('verification');
  if (isCrossOrigin(response.response.clientDataJSON)) return reject('verification');

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: toAssertion(response),
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: passkey.counter,
        transports: Array.from(passkey.transports ?? []) as RegistrationResponseJSON['response']['transports'],
      },
    });
  } catch (error) {
    return reject(/counter value/.test((error as Error).message) ? 'counter' : 'verification');
  }
  // A signature that does not match does not throw.
  if (verification.verified !== true) return reject('verification');
  const info = verification.authenticationInfo;
  if (info.credentialDeviceType !== passkey.deviceType) return reject('verification');

  const updated = await User.findOneAndUpdate(
    {
      _id: user._id,
      status: User.STATUS_ACTIVE,
      password: { $type: 'string', $ne: '' },
      authVersion: versionMatch(authVersion),
      mfaFenceVersion: versionMatch(mfaFenceVersion),
      'mfa.passkeys': {
        $elemMatch: { id: passkey.id, credentialId: passkey.credentialId, rpId, counter: passkey.counter, backedUp: passkey.backedUp },
      },
    },
    {
      $set: { 'mfa.passkeys.$.counter': info.newCounter, 'mfa.passkeys.$.backedUp': info.credentialBackedUp },
      $max: { 'mfa.passkeys.$.lastUsedAt': now },
    },
    { returnDocument: 'after' },
  );
  if (!updated) return reject('conflict');
  return { ok: true, user: updated, verifiedAt: now };
}

export interface AuthorizePasskeyRegistrationInput {
  /** The intent, already moved to `proving`. */
  intent: RegistrationIntentRecord;
  proof: PasskeyRegistrationAuthorizeRequest['proof'];
  now: Date;
}

export type AuthorizePasskeyRegistrationResult = { ok: true; authorization: string; expiresIn: number; options: PasskeyRegistrationOptions } | PasskeyFailure;

/** A failed proof ends the intent. A second factor spent on a proof stays spent. */
export async function authorizePasskeyRegistration(crowi: Crowi, input: AuthorizePasskeyRegistrationInput): Promise<AuthorizePasskeyRegistrationResult> {
  const { intent } = input;
  let completed = false;
  try {
    const result = await proveAndAuthorize(crowi, input);
    completed = result.ok;
    return result;
  } finally {
    if (!completed) await releaseRegistrationIntent(crowi, { userId: intent.userId, intentId: intent.intentId });
  }
}

async function proveAndAuthorize(crowi: Crowi, { intent, proof, now }: AuthorizePasskeyRegistrationInput): Promise<AuthorizePasskeyRegistrationResult> {
  const { userId, authVersion, mfaFenceVersion } = intent;
  const User = crowi.model('User');
  const current = await loadSelfServiceUser(crowi, userId);
  if (!current) return passkeyFailure('PASSKEY_INTENT_INVALID');
  if ((current.authVersion ?? 0) !== authVersion || (current.mfaFenceVersion ?? 0) !== mfaFenceVersion) return passkeyFailure('PASSKEY_INTENT_INVALID');
  if (!isPasskeyEligible(crowi, current)) return passkeyFailure('PASSKEY_NOT_ELIGIBLE');

  if (proof.kind === 'password') {
    const checked = await checkSelfServiceFactor(
      crowi,
      current,
      { password: proof.password, method: proof.factor?.method, code: proof.factor?.code },
      now,
      'registration',
    );
    if (!checked.ok) return passkeyFailure(FACTOR_FAILURES[checked.body.error.code]);
    if (checked.proof && !(await spendSecondFactor(crowi, { userId, guard: { authVersion, mfaFenceVersion, proof: checked.proof } }))) {
      return passkeyFailure('TWO_FACTOR_CODE_INVALID');
    }
  } else {
    if (!intent.proofChallenge) return passkeyFailure('PASSKEY_INTENT_INVALID');
    const asserted = await verifyPasskeyAssertion(crowi, {
      response: proof.response,
      challenge: intent.proofChallenge,
      rpId: intent.rpId,
      origin: intent.origin,
      expectedUserId: userId,
      authVersion,
      mfaFenceVersion,
      now,
    });
    if (!asserted.ok) return passkeyFailure('PASSKEY_INTENT_INVALID');
  }

  const generations = { _id: userId, status: User.STATUS_ACTIVE, authVersion: versionMatch(authVersion), mfaFenceVersion: versionMatch(mfaFenceVersion) };
  await initializeUserHandle(crowi, generations);
  const snapshot = await User.findOne(generations).select('+mfa.passkeys +mfa.passkeyUserHandle').read('primary');
  const userHandle = snapshot?.mfa?.passkeyUserHandle;
  if (!snapshot || !userHandle) return passkeyFailure('PASSKEY_INTENT_INVALID');
  if (passkeysOf(snapshot).length >= MAX_PASSKEYS) return passkeyFailure('PASSKEY_LIMIT_REACHED');

  const excludedIds = passkeysOf(snapshot)
    .filter((passkey) => passkey.rpId === intent.rpId)
    .map((passkey) => passkey.credentialId);
  const remainingMs = Math.max(intent.expiresAt.getTime() - now.getTime(), 1);
  const options: PasskeyRegistrationOptions = await generateRegistrationOptions({
    rpName: resolveInstanceDisplayName(crowi),
    rpID: intent.rpId,
    userName: snapshot.username,
    userDisplayName: snapshot.name,
    userID: new Uint8Array(Buffer.from(userHandle, 'base64url')),
    timeout: remainingMs,
    attestationType: 'none',
    excludeCredentials: excludedIds.map((id) => ({ id })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
  });

  const authorization = newPasskeyToken();
  const authorized = await transitionRegistrationIntent(crowi, {
    userId,
    intentId: intent.intentId,
    authVersion,
    mfaFenceVersion,
    now,
    from: 'proving',
    to: 'authorized',
    set: { authorizationHash: sha256hex(authorization), registrationChallenge: options.challenge, excludedIds, userHandle },
  });
  if (!authorized) return passkeyFailure('PASSKEY_INTENT_INVALID');
  return { ok: true, authorization, expiresIn: Math.max(1, Math.ceil(remainingMs / 1000)), options };
}

/** Kept for good once set: the authenticators of the account remember it. */
async function initializeUserHandle(crowi: Crowi, generations: Record<string, unknown>): Promise<void> {
  const User = crowi.model('User');
  for (let attempt = 0; ; attempt += 1) {
    try {
      await User.updateOne(
        { ...generations, 'mfa.passkeyUserHandle': null },
        { $set: { 'mfa.passkeyUserHandle': crypto.randomBytes(32).toString('base64url') } },
      );
      return;
    } catch (error) {
      // 32 random bytes colliding with another account's: draw again.
      if (!isDuplicateKeyError(error) || attempt >= 2) throw error;
    }
  }
}

/**
 * `none`, or the self attestation a browser may pass through unchanged for an authenticator with a zero AAGUID even
 * when `none` was asked for: `packed` without a certificate chain.
 */
function isTrustlessAttestation(attestationObject: string): boolean {
  const attestation = decodeAttestationObject(isoBase64URL.toBuffer(attestationObject));
  const format = attestation.get('fmt');
  return format === 'none' || (format === 'packed' && attestation.get('attStmt').get('x5c') === undefined);
}

/** The key the browser made, or `null` when anything about it is not acceptable. */
async function verifyNewPasskey(
  intent: RegistrationIntentRecord,
  response: PasskeyRegistrationResponse,
): Promise<Omit<PasskeyCredential, 'id' | 'name' | 'createdAt' | 'lastUsedAt'> | null> {
  if (!intent.registrationChallenge || isCrossOrigin(response.response.clientDataJSON)) return null;
  try {
    // Certificate chains are refused before the library would check them or ask a metadata service.
    if (!isTrustlessAttestation(response.response.attestationObject)) return null;
    const verification = await verifyRegistrationResponse({
      response: toAttestation(response),
      expectedChallenge: intent.registrationChallenge,
      expectedOrigin: intent.origin,
      expectedRPID: intent.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
    if (verification.verified !== true || !verification.registrationInfo) return null;
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;

    const credentialId = credential.id;
    const bytes = Buffer.from(credentialId, 'base64url');
    const counterValid = Number.isInteger(credential.counter) && credential.counter >= 0 && credential.counter <= 0xffffffff;
    if (credentialId !== response.id || bytes.toString('base64url') !== credentialId) return null;
    if (bytes.length === 0 || bytes.length > PASSKEY_MAX_CREDENTIAL_ID_BYTES) return null;
    if (credential.publicKey.length > MAX_PUBLIC_KEY_BYTES || !counterValid) return null;

    return {
      credentialId,
      publicKey: Buffer.from(credential.publicKey),
      rpId: intent.rpId,
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      transports: [...new Set(credential.transports ?? [])].filter((transport) => TRANSPORTS.includes(transport)).slice(0, MAX_TRANSPORTS),
    };
  } catch {
    return null;
  }
}

export interface CommitPasskeyRegistrationInput {
  /** The intent, already moved to `completing`, which used up the authorization. */
  intent: RegistrationIntentRecord;
  response: PasskeyRegistrationResponse;
  name?: string;
  now: Date;
}

export async function commitPasskeyRegistration(
  crowi: Crowi,
  input: CommitPasskeyRegistrationInput,
): Promise<{ ok: true; user: UserDocument } | PasskeyFailure> {
  const { intent } = input;
  try {
    const verified = await verifyNewPasskey(intent, input.response);
    if (!verified) return passkeyFailure('PASSKEY_INVALID');
    return await storePasskey(crowi, input, { ...verified, id: crypto.randomUUID(), name: input.name ?? 'Passkey', createdAt: input.now, lastUsedAt: null });
  } finally {
    await releaseRegistrationIntent(crowi, { userId: intent.userId, intentId: intent.intentId });
  }
}

async function storePasskey(
  crowi: Crowi,
  { intent }: CommitPasskeyRegistrationInput,
  passkey: PasskeyCredential,
): Promise<{ ok: true; user: UserDocument } | PasskeyFailure> {
  const { userId, intentId, authVersion, mfaFenceVersion, userHandle, rpId } = intent;
  // Still ours and still in time.
  const held = await transitionRegistrationIntent(crowi, { userId, intentId, now: new Date(), from: 'completing', to: 'completing' });
  if (!held || !userHandle) return passkeyFailure('PASSKEY_INTENT_INVALID');

  const User = crowi.model('User');
  const sameRpIds = {
    $map: {
      input: { $filter: { input: { $ifNull: ['$mfa.passkeys', []] }, cond: { $eq: ['$$this.rpId', { $literal: rpId }] } } },
      in: '$$this.credentialId',
    },
  };
  let user: UserDocument | null;
  try {
    user = await User.findOneAndUpdate(
      {
        _id: userId,
        status: User.STATUS_ACTIVE,
        password: { $type: 'string', $ne: '' },
        authVersion: versionMatch(authVersion),
        mfaFenceVersion: versionMatch(mfaFenceVersion),
        'mfa.passkeyUserHandle': userHandle,
        'mfa.passkeys.credentialId': { $ne: passkey.credentialId },
        [`mfa.passkeys.${MAX_PASSKEYS - 1}`]: { $exists: false },
        $expr: { $setEquals: [sameRpIds, { $literal: intent.excludedIds ?? [] }] },
      },
      { $push: { 'mfa.passkeys': passkey }, $inc: { authVersion: 1, mfaFenceVersion: 1 } },
      { returnDocument: 'after' },
    ).select('+mfa.passkeys');
  } catch (error) {
    if (isDuplicateKeyError(error)) return passkeyFailure('PASSKEY_DUPLICATE');
    throw error;
  }
  if (user) return { ok: true, user };

  const current = await User.findById(userId).select('+mfa.passkeys').read('primary');
  const stored = current ? passkeysOf(current) : [];
  if (stored.length >= MAX_PASSKEYS) return passkeyFailure('PASSKEY_LIMIT_REACHED');
  if (stored.some((candidate) => candidate.credentialId === passkey.credentialId)) return passkeyFailure('PASSKEY_DUPLICATE');
  return passkeyFailure('PASSKEY_INTENT_INVALID');
}

/** One read; key material and the password hash are measured in the database and never loaded. */
export async function readPasskeyStatus(
  crowi: Crowi,
  input: { userId: Types.ObjectId; rpId: string },
): Promise<{ passkeys: PasskeySummary[]; hasPassword: boolean; totpEnabled: boolean } | null> {
  const [row] = await crowi.model('User').aggregate<{
    passkeys: PasskeyCredential[];
    hasPassword: boolean;
    totpEnabledAt?: Date | null;
  }>([
    { $match: { _id: input.userId } },
    {
      $project: {
        passkeys: {
          $map: {
            input: { $ifNull: ['$mfa.passkeys', []] },
            in: {
              id: '$$this.id',
              name: '$$this.name',
              rpId: '$$this.rpId',
              createdAt: '$$this.createdAt',
              lastUsedAt: '$$this.lastUsedAt',
            },
          },
        },
        hasPassword: { $ne: [{ $ifNull: ['$password', ''] }, ''] },
        totpEnabledAt: '$mfa.totp.enabledAt',
      },
    },
  ]);
  if (!row) return null;
  return {
    passkeys: row.passkeys.map((passkey) => toPasskeySummary(passkey, input.rpId)),
    hasPassword: row.hasPassword,
    totpEnabled: row.totpEnabledAt != null,
  };
}

/**
 * A sign-in of this session within the last five minutes that used a local factor the account still requires. A
 * password reset alone, an external provider, an activation or an invitation does not count.
 */
export function hasRecentLocalAuth(input: { amr: readonly string[]; authTime: unknown; totpEnabled: boolean; now: Date }): boolean {
  const { amr, authTime, totpEnabled, now } = input;
  if (typeof authTime !== 'number' || !Number.isInteger(authTime)) return false;
  const age = Math.floor(now.getTime() / 1000) - authTime;
  if (age < 0 || age > RECENT_AUTH_MAX_AGE_SECONDS) return false;
  if (amr.includes('webauthn')) return true;
  return amr.includes('pwd') && (!totpEnabled || amr.includes('otp') || amr.includes('recovery'));
}

interface ManageInput {
  userId: Types.ObjectId;
  passkeyId: string;
  authVersion: number;
  mfaFenceVersion: number;
}

const manageFilter = (crowi: Crowi, { userId, passkeyId, authVersion, mfaFenceVersion }: ManageInput) => ({
  _id: userId,
  status: crowi.model('User').STATUS_ACTIVE,
  authVersion: versionMatch(authVersion),
  mfaFenceVersion: versionMatch(mfaFenceVersion),
  'mfa.passkeys.id': passkeyId,
});

async function manageFailure(crowi: Crowi, { userId, authVersion, mfaFenceVersion, passkeyId }: ManageInput): Promise<PasskeyFailure> {
  const current = await crowi.model('User').findById(userId).select('+mfa.passkeys').read('primary');
  const unchanged = current && (current.authVersion ?? 0) === authVersion && (current.mfaFenceVersion ?? 0) === mfaFenceVersion;
  const found = current && passkeysOf(current).some((passkey) => passkey.id === passkeyId);
  return passkeyFailure(unchanged && !found ? 'PASSKEY_NOT_FOUND' : 'PASSKEY_INTENT_INVALID');
}

export async function renamePasskey(
  crowi: Crowi,
  input: ManageInput & { name: string; rpId: string },
): Promise<{ ok: true; passkey: PasskeySummary } | PasskeyFailure> {
  const user = await crowi
    .model('User')
    .findOneAndUpdate(manageFilter(crowi, input), { $set: { 'mfa.passkeys.$.name': input.name } }, { returnDocument: 'after' })
    .select('+mfa.passkeys');
  const passkey = user && passkeysOf(user).find((candidate) => candidate.id === input.passkeyId);
  if (!passkey) return manageFailure(crowi, input);
  return { ok: true, passkey: toPasskeySummary(passkey, input.rpId) };
}

export async function removePasskey(crowi: Crowi, input: ManageInput): Promise<{ ok: true; user: UserDocument } | PasskeyFailure> {
  const owner = await crowi.model('User').findById(input.userId);
  if (owner && (await wouldRemoveLastSignInMethod(crowi, owner, { passkeyId: input.passkeyId }))) return passkeyFailure('LAST_SIGN_IN_METHOD_REQUIRED');
  const user = await crowi
    .model('User')
    .findOneAndUpdate(
      manageFilter(crowi, input),
      { $pull: { 'mfa.passkeys': { id: input.passkeyId } }, $inc: { authVersion: 1, mfaFenceVersion: 1 } },
      { returnDocument: 'after' },
    )
    .select('+mfa.passkeys');
  if (!user) return manageFailure(crowi, input);
  return { ok: true, user };
}

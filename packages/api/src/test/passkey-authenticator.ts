/**
 * A software authenticator for the passkey suites: real keys, real COSE/CBOR
 * and real signatures, in the JSON shape a browser sends. Nothing about
 * verification or option generation is mocked.
 */
import crypto from 'node:crypto';

import type { PasskeyAuthenticationResponse, PasskeyRegistrationResponse } from '@crowi/api-contract';
import { isoCBOR } from '@simplewebauthn/server/helpers';

/** `ES384` is an algorithm the server does not offer. */
export type SoftwareAlgorithm = 'ES256' | 'RS256' | 'EdDSA' | 'ES384';

export interface CeremonyFlags {
  up?: boolean;
  uv?: boolean;
  /** Backup eligible: a passkey that can be synced. */
  be?: boolean;
  /** Backed up. */
  bs?: boolean;
}

export interface CeremonyOverrides {
  origin?: string;
  rpId?: string;
  challenge?: string;
  type?: string;
  crossOrigin?: boolean;
  flags?: CeremonyFlags;
  counter?: number;
}

const b64 = (value: Uint8Array | Buffer | string): string => Buffer.from(value).toString('base64url');
const sha256 = (value: Uint8Array | string): Buffer => crypto.createHash('sha256').update(value).digest();

function generateKeyPair(algorithm: SoftwareAlgorithm) {
  if (algorithm === 'ES256') return crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  if (algorithm === 'ES384') return crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
  if (algorithm === 'RS256') return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return crypto.generateKeyPairSync('ed25519');
}

export class SoftwarePasskeyAuthenticator {
  readonly credentialIdBytes: Buffer;
  readonly credentialId: string;
  userHandle = '';
  counter = 0;
  private readonly keys: crypto.KeyPairKeyObjectResult;

  constructor(
    readonly options: { algorithm?: SoftwareAlgorithm; synced?: boolean; rpId: string; origin: string; credentialId?: Buffer } = {
      rpId: 'wiki.example.com',
      origin: 'https://wiki.example.com',
    },
  ) {
    this.credentialIdBytes = options.credentialId ?? crypto.randomBytes(32);
    this.credentialId = b64(this.credentialIdBytes);
    this.keys = generateKeyPair(options.algorithm ?? 'ES256');
  }

  private coseKey(): Uint8Array {
    const algorithm = this.options.algorithm ?? 'ES256';
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as Record<string, string>;
    const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'));
    if (algorithm === 'ES256' || algorithm === 'ES384') {
      return isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, algorithm === 'ES256' ? -7 : -35],
          [-1, algorithm === 'ES256' ? 1 : 2],
          [-2, bytes(jwk.x)],
          [-3, bytes(jwk.y)],
        ]),
      );
    }
    if (algorithm === 'RS256') {
      return isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 3],
          [3, -257],
          [-1, bytes(jwk.n)],
          [-2, bytes(jwk.e)],
        ]),
      );
    }
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, bytes(jwk.x)],
      ]),
    );
  }

  private flagsByte(flags: CeremonyFlags, attested: boolean): number {
    const synced = this.options.synced ?? true;
    const { up = true, uv = true, be = synced, bs = synced } = flags;
    return (up ? 0x01 : 0) | (uv ? 0x04 : 0) | (be ? 0x08 : 0) | (bs ? 0x10 : 0) | (attested ? 0x40 : 0);
  }

  private authData(overrides: CeremonyOverrides, counter: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    const parts = [sha256(overrides.rpId ?? this.options.rpId), Buffer.from([this.flagsByte(overrides.flags ?? {}, attested)]), count];
    if (attested) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(this.credentialIdBytes.length);
      parts.push(Buffer.alloc(16), length, this.credentialIdBytes, Buffer.from(this.coseKey()));
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, overrides: CeremonyOverrides): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: overrides.type ?? type,
        challenge: overrides.challenge ?? challenge,
        origin: overrides.origin ?? this.options.origin,
        crossOrigin: overrides.crossOrigin ?? false,
      }),
    );
  }

  /** Answers the creation options; remembers the user handle it was given, as a discoverable credential does. */
  register(
    options: { challenge: string; user: { id: string } },
    overrides: CeremonyOverrides & { fmt?: string; x5c?: boolean; transports?: string[] } = {},
  ): PasskeyRegistrationResponse {
    this.userHandle = options.user.id;
    this.counter = overrides.counter ?? this.counter;
    const clientDataJSON = this.clientData('webauthn.create', options.challenge, overrides);
    const authData = this.authData(overrides, this.counter, true);
    const attStmt = new Map<string, unknown>();
    // Self attestation: the new key signs for itself, unless a test adds a certificate chain.
    if (overrides.fmt === 'packed') {
      const algorithm = this.options.algorithm ?? 'ES256';
      const signature = crypto.sign(algorithm === 'EdDSA' ? null : 'sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.keys.privateKey);
      attStmt.set('alg', { ES256: -7, ES384: -35, RS256: -257, EdDSA: -8 }[algorithm]).set('sig', new Uint8Array(signature));
      if (overrides.x5c) attStmt.set('x5c', [new Uint8Array([0x30, 0x00])]);
    }
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ['fmt', overrides.fmt ?? 'none'],
        ['attStmt', attStmt],
        ['authData', new Uint8Array(authData)],
      ]) as never,
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: b64(clientDataJSON),
        attestationObject: b64(attestationObject),
        transports: overrides.transports ?? ['internal', 'hybrid'],
      },
      clientExtensionResults: {},
    };
  }

  /** `signer` lets a test sign with a key other than the registered one, keeping everything else right. */
  assert(
    options: { challenge: string },
    overrides: CeremonyOverrides & { userHandle?: string; signer?: SoftwarePasskeyAuthenticator } = {},
  ): PasskeyAuthenticationResponse {
    this.counter = overrides.counter ?? this.counter;
    const authData = this.authData(overrides, this.counter, false);
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, overrides);
    const data = Buffer.concat([authData, sha256(clientDataJSON)]);
    const signer = overrides.signer ?? this;
    const algorithm = signer.options.algorithm ?? 'ES256';
    const signature = crypto.sign(algorithm === 'EdDSA' ? null : 'sha256', data, signer.keys.privateKey);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authData),
        signature: b64(signature),
        userHandle: overrides.userHandle ?? this.userHandle,
      },
      clientExtensionResults: {},
    };
  }
}

/**
 * Unit test for the collab wire schemas, focusing on the independent serialized access vector
 * (RFC-0026). Run with `node --test` via `tsx`, matching the sibling `schemas/page.test.ts`.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  equalSerializedAccessVector,
  equalWsCredentialRef,
  type SerializedAccessVectorV1,
  SerializedAccessVectorV1Schema,
  type WsCredentialRef,
  WsTokenPayloadSchema,
} from './collab';
import { NotificationsTokenPayloadSchema } from './notification';
import { PresenceTokenPayloadSchema } from './presence';

const hex = (n: number) => n.toString(16).padStart(24, '0');
const digest = (n: number) => n.toString(16).padStart(64, '0');

const legacyVector: SerializedAccessVectorV1 = {
  version: 1,
  authorityMode: 'legacy',
  pageId: hex(1),
  pageAccessGeneration: 0,
  effectivePolicyId: null,
  actorId: hex(2),
  authorityVersion: 0,
  legacyPageAuthorizationDigest: digest(3),
};

const modelVector: SerializedAccessVectorV1 = {
  version: 1,
  authorityMode: 'model',
  pageId: hex(1),
  pageAccessGeneration: 4,
  effectivePolicyId: hex(5),
  policyAuthorizationEpoch: 2,
  actorId: hex(2),
  actorAuthorizationGeneration: 7,
  authorityVersion: 3,
  pageLifecycleDigest: digest(6),
};

/** Every field of every variant paired with a value that differs from the fixture's. */
const serializedAccessVectorV1Cases: ReadonlyArray<{ variant: string; base: SerializedAccessVectorV1; field: string; changed: unknown }> = [
  { variant: 'legacy', base: legacyVector, field: 'pageId', changed: hex(9) },
  { variant: 'legacy', base: legacyVector, field: 'pageAccessGeneration', changed: 1 },
  { variant: 'legacy', base: legacyVector, field: 'effectivePolicyId', changed: hex(9) },
  { variant: 'legacy', base: legacyVector, field: 'actorId', changed: hex(9) },
  { variant: 'legacy', base: legacyVector, field: 'authorityVersion', changed: 1 },
  { variant: 'legacy', base: legacyVector, field: 'legacyPageAuthorizationDigest', changed: digest(9) },
  { variant: 'model', base: modelVector, field: 'pageId', changed: hex(9) },
  { variant: 'model', base: modelVector, field: 'pageAccessGeneration', changed: 5 },
  { variant: 'model', base: modelVector, field: 'effectivePolicyId', changed: hex(9) },
  { variant: 'model', base: modelVector, field: 'policyAuthorizationEpoch', changed: 3 },
  { variant: 'model', base: modelVector, field: 'actorId', changed: hex(9) },
  { variant: 'model', base: modelVector, field: 'actorAuthorizationGeneration', changed: 8 },
  { variant: 'model', base: modelVector, field: 'authorityVersion', changed: 4 },
  { variant: 'model', base: modelVector, field: 'pageLifecycleDigest', changed: digest(9) },
];

describe('schemas/collab — serialized access vector', () => {
  it('keeps the current token schema valid and round trips both independent serialized access vector variants', () => {
    const cred = { kind: 'web', authVersion: 0 };
    const token = WsTokenPayloadSchema.safeParse({ userId: hex(2), pageId: hex(1), readonly: false, epoch: 0, av: legacyVector, cred, iat: 1, exp: 2 });
    assert.equal(token.success, true);

    for (const vector of [legacyVector, modelVector]) {
      const parsed = SerializedAccessVectorV1Schema.parse(JSON.parse(JSON.stringify(vector)));
      assert.deepEqual(parsed, vector);
      assert.equal(equalSerializedAccessVector(parsed, vector), true);
    }
  });

  it('changes equality for each field and rejects missing fields and unknown variants', () => {
    for (const { variant, base, field, changed } of serializedAccessVectorV1Cases) {
      const other = { ...base, [field]: changed } as SerializedAccessVectorV1;
      assert.equal(equalSerializedAccessVector(base, other), false, `${variant}.${field} must participate in equality`);
      assert.equal(equalSerializedAccessVector(other, base), false, `${variant}.${field} equality must be symmetric`);

      const { [field]: _removed, ...missing } = base as Record<string, unknown>;
      assert.equal(SerializedAccessVectorV1Schema.safeParse(missing).success, false, `${variant}.${field} must be required`);
    }

    // Different variants are never equal, even when every shared field matches.
    assert.equal(equalSerializedAccessVector(legacyVector, modelVector), false);

    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...modelVector, version: 2 }).success, false);
    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...modelVector, authorityMode: 'hybrid' }).success, false);
    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...modelVector, extra: true }).success, false);
    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...legacyVector, policyAuthorizationEpoch: 1 }).success, false);
  });

  it('rejects a model vector whose epoch or policy id is missing, zero, fractional, negative or null', () => {
    for (const epoch of [0, -1, 1.5, null, undefined]) {
      assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...modelVector, policyAuthorizationEpoch: epoch }).success, false);
    }
    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...modelVector, effectivePolicyId: null }).success, false);
    // The legacy variant has no epoch or generation to fabricate: a null policy id is legitimate there.
    assert.equal(SerializedAccessVectorV1Schema.safeParse({ ...legacyVector, effectivePolicyId: null }).success, true);
  });

  it('keeps the internal vector schema unreachable from route registry and OpenAPI components', () => {
    const packageRoot = resolve(__dirname, '..', '..');
    const names = ['SerializedAccessVectorV1', 'SerializedLegacyAccessVectorV1', 'SerializedModelAccessVectorV1', 'equalSerializedAccessVector'];

    // The generated documents are the OpenAPI components an HTTP client can see.
    for (const artifact of ['openapi.json', 'openapi.yaml', join('src', 'generated', 'openapi.ts')]) {
      const text = readFileSync(join(packageRoot, artifact), 'utf8');
      for (const name of names) assert.equal(text.includes(name), false, `${artifact} must not mention ${name}`);
    }

    // The route registry: no contract module or the client composition may import the vector schemas.
    const routeSources: string[] = [join(packageRoot, 'src', 'client.ts')];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) routeSources.push(full);
      }
    };
    walk(join(packageRoot, 'src', 'contracts'));
    for (const file of routeSources) {
      const text = readFileSync(file, 'utf8');
      for (const name of names) assert.equal(text.includes(name), false, `${file} must not reference ${name}`);
    }
  });
});

describe('D-1: av欠損、variant/shape/actor/page不一致、全component比較', () => {
  const claims = { userId: hex(2), pageId: hex(1), readonly: false, epoch: 0, cred: { kind: 'web', authVersion: 0 }, iat: 1, exp: 2 };

  it('requires the vector and accepts either variant whose actor and Page are the token own', () => {
    assert.equal(WsTokenPayloadSchema.safeParse(claims).success, false);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: legacyVector }).success, true);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: modelVector }).success, true);
  });

  it('rejects an unknown variant, a malformed shape and a vector of another actor or Page', () => {
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: { ...modelVector, authorityMode: 'hybrid' } }).success, false);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: { ...legacyVector, version: 2 } }).success, false);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: { ...legacyVector, extra: 1 } }).success, false);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: { ...legacyVector, actorId: hex(9) } }).success, false);
    assert.equal(WsTokenPayloadSchema.safeParse({ ...claims, av: { ...modelVector, pageId: hex(9) } }).success, false);
  });

  it('keeps every component of the parsed vector so a boundary can compare the whole of it', () => {
    for (const { base, field, changed } of serializedAccessVectorV1Cases) {
      if (field === 'actorId' || field === 'pageId') continue;
      const parsed = WsTokenPayloadSchema.parse({ ...claims, av: base });
      const other = { ...base, [field]: changed } as SerializedAccessVectorV1;
      assert.equal(equalSerializedAccessVector(parsed.av, base), true);
      assert.equal(equalSerializedAccessVector(parsed.av, other), false, `${field} must survive the token round trip`);
    }
  });
});

describe('schemas/collab — realtime token credential reference', () => {
  const refs: WsCredentialRef[] = [
    { kind: 'web', authVersion: 3 },
    { kind: 'pat', tokenId: hex(7) },
    { kind: 'oauth', clientId: 'client-1', expiresAt: 1_900_000_000, apiCredentialVersion: 1 },
  ];
  const payloads = [
    { schema: WsTokenPayloadSchema, claims: { userId: hex(2), pageId: hex(1), readonly: false, epoch: 0, av: legacyVector } },
    { schema: PresenceTokenPayloadSchema, claims: { userId: hex(2), pageId: hex(1) } },
    { schema: NotificationsTokenPayloadSchema, claims: { selfUserId: hex(2), jti: '00000000-0000-4000-8000-000000000000' } },
  ];

  it('token payloads require a known credential reference', () => {
    const rejected = [
      undefined,
      { kind: 'session', authVersion: 0 },
      { kind: 'web' },
      { kind: 'web', authVersion: -1 },
      { kind: 'web', authVersion: 0, tokenId: hex(7) },
      { kind: 'pat', tokenId: 'not-an-id' },
      { kind: 'oauth', clientId: '', expiresAt: 1, apiCredentialVersion: 1 },
      { kind: 'oauth', clientId: 'client-1', expiresAt: 1 },
      { kind: 'oauth', clientId: 'client-1', expiresAt: 1, apiCredentialVersion: -1 },
    ];
    for (const { schema, claims } of payloads) {
      for (const cred of refs) assert.equal(schema.safeParse({ ...claims, cred, iat: 1, exp: 2 }).success, true);
      for (const cred of rejected) assert.equal(schema.safeParse({ ...claims, cred, iat: 1, exp: 2 }).success, false, JSON.stringify(cred));
    }
  });

  it('compares every field of a credential reference', () => {
    for (const ref of refs) assert.equal(equalWsCredentialRef(ref, { ...ref }), true);
    assert.equal(equalWsCredentialRef(refs[0], { kind: 'web', authVersion: 4 }), false);
    assert.equal(equalWsCredentialRef(refs[1], { kind: 'pat', tokenId: hex(8) }), false);
    assert.equal(equalWsCredentialRef(refs[2], { kind: 'oauth', clientId: 'client-1', expiresAt: 1_900_000_001, apiCredentialVersion: 1 }), false);
    assert.equal(equalWsCredentialRef(refs[2], { kind: 'oauth', clientId: 'client-1', expiresAt: 1_900_000_000, apiCredentialVersion: 2 }), false);
    assert.equal(equalWsCredentialRef(refs[0], refs[1]), false);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type BundleSource, canonicalJson, qualifyRef, sha256Hex, sourceRefDigest, validateBundle } from '@crowi/import-contract';
import type { ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { baseSpec, historyAccessNote, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { note } from '../../../../import-contract/src/__fixtures__/sources/shared';
import type { PersonIdentity, RoleIdentity } from './people-roles';
import { createImportIdSource } from './plan-allocation';
import { formatImportPlanReport, projectValidationReport } from './plan-report';
import { decodeRoleOrder, ImportPlanSchema, type PersonPlanEntry, type RolePlanEntry } from './plan-types';
import {
  MISSING_AUTHOR_HELPER_REF,
  planImportMemberships,
  planImportPeople,
  planImportRoles,
  resolveImportAuthor,
  toPlannedRoleIdentity,
} from './target-identities';

const source = { kind: 'fixture', instance: 'src', dataset: 'ds', adapter: { name: 'a', version: '1' }, contractVersion: '1.0' } as BundleSource;
const origin = { source, sourceIdentityDigest: sha256Hex(Buffer.from('identity')), migrationIdentity: sha256Hex(Buffer.from('migration')) };
const EXECUTION_AT = '2026-03-01T00:00:00.000Z';
const RUN_ID = '0'.repeat(23) + '9';
const id = (n: number) => n.toString(16).padStart(24, '0');

const fixedIds = () => {
  let counter = 0;
  return createImportIdSource({ random: (size) => Buffer.from((++counter).toString(16).padStart(size * 2, '0'), 'hex') });
};

const userIdOf = (ref: string) => sha256Hex(canonicalJson(['crowi.import.person-id.v1', origin.migrationIdentity, ref], 1 << 20, 100)).slice(0, 24);

type PeopleFacts = Awaited<ReturnType<ImportPlanTargetReader['readPeople']>>;
const peopleReader = (facts: Partial<PeopleFacts> = {}) => ({
  readPeople: jest.fn(async () => ({ people: [], ineligibleIds: [], usernameConflicts: [], emailConflicts: [], ...facts })),
});

const person = (name: string, extra: { displayName?: string; email?: string; username?: string } = {}) => ({
  ref: `person/${name}` as const,
  displayName: extra.displayName ?? name,
  email: extra.email,
  username: 'username' in extra ? extra.username : name,
});

const existing = (n: number, extra: Partial<PersonIdentity> = {}): PersonIdentity => ({
  userId: id(n),
  username: `existing${n}`,
  name: `Existing ${n}`,
  email: `e${n}@example.invalid`,
  status: 2,
  admin: false,
  ...extra,
});

const people = async (
  records: ReturnType<typeof person>[],
  options: { facts?: Partial<PeopleFacts>; mappings?: { person: `person/${string}`; userId: string }[]; helper?: boolean } = {},
) => {
  const result = await planImportPeople(
    { ...origin, people: records, mappings: options.mappings ?? [], missingAuthorHelper: options.helper ?? false },
    peopleReader(options.facts),
    fixedIds(),
  );
  if (result.kind === 'complete') for (const entry of result.value) ImportPlanSchema.shape.people.element.parse(entry);
  return result;
};

const entriesOf = async (...args: Parameters<typeof people>): Promise<readonly PersonPlanEntry[]> => {
  const result = await people(...args);
  if (result.kind !== 'complete') throw new Error(JSON.stringify(result.issues));
  return result.value;
};

const usernames = (entries: readonly PersonPlanEntry[]) =>
  Object.fromEntries(entries.map((e) => [e.ref.replace('person/', ''), e.step.kind === 'person.create' ? e.step.username : e.step.expected.username]));

describe('import identities: people (AC-11)', () => {
  it('creates a new person even when the email is claimed, recording the claim', async () => {
    const [entry] = await entriesOf([person('alice', { email: 'A@example.invalid' })], {
      facts: { emailConflicts: [{ value: 'a@example.invalid', userIds: [id(2), id(1)] }] },
    });
    expect(entry).toMatchObject({
      claimCollisionUserIds: [id(1), id(2)],
      reason: 'retained',
      step: { kind: 'person.create', userId: userIdOf('person/alice') },
    });
    expect(entry.syntheticEmail).toBe(`imported-${userIdOf('person/alice')}@import.invalid`);
  });

  it('maps many source people onto one existing person, without touching it', async () => {
    const mappings = [
      { person: 'person/a' as const, userId: id(1) },
      { person: 'person/b' as const, userId: id(1) },
    ];
    const entries = await entriesOf([person('a'), person('b', { username: undefined })], { mappings, facts: { people: [existing(1, { status: 3 })] } });
    expect(entries).toEqual([
      expect.objectContaining({ reason: 'mapped', syntheticEmail: null, originalUsernameDigest: sha256Hex(Buffer.from('a')) }),
      expect.objectContaining({ reason: 'mapped', originalUsernameDigest: null }),
    ]);
    expect(entries[0].step).toEqual({
      kind: 'person.map',
      expected: {
        userId: id(1),
        username: 'existing1',
        name: 'Existing 1',
        emailDigest: sha256Hex(Buffer.from('e1@example.invalid')),
        status: 3,
        admin: false,
      },
    });
  });

  it('refuses a mapped person who is missing, ineligible or neither active nor suspended', async () => {
    const mappings = [
      { person: 'person/a' as const, userId: id(1) },
      { person: 'person/b' as const, userId: id(2) },
      { person: 'person/c' as const, userId: id(3) },
    ];
    const result = await people([person('a'), person('b'), person('c')], {
      mappings,
      facts: { people: [existing(2), existing(3, { status: 4 })], ineligibleIds: [id(2)] },
    });
    expect(result).toMatchObject({
      kind: 'issues',
      issues: ['a', 'b', 'c'].map((name) => ({
        code: 'mapped-person-unusable',
        refs: [`person/${name}`],
        subjects: [{ kind: 'person', ref: `person/${name}`, path: null, title: null, name }],
      })),
    });
  });

  it('keeps a usable display name and replaces the others', async () => {
    const entries = await entriesOf([person('a', { displayName: 'Ann Lee' }), person('b', { displayName: 'b@c' }), person('c', { displayName: '' })]);
    expect(entries.map((e) => e.step.kind === 'person.create' && e.step.name)).toEqual([
      'Ann Lee',
      expect.stringMatching(/^Imported person [0-9a-f]{8}$/),
      expect.stringMatching(/^Imported person [0-9a-f]{8}$/),
    ]);
  });
});

describe('import identities: usernames (AC-12)', () => {
  const fallbackOf = (name: string) => `import-${userIdOf(`person/${name}`)}`;

  it('gives the same user id for the same input, falling back case-only duplicates', async () => {
    const records = [person('a', { username: 'Sam' }), person('b', { username: 'sam' }), person('c', { username: 'ok' })];
    const entries = await entriesOf(records);
    expect(usernames(entries)).toEqual({ a: fallbackOf('a'), b: fallbackOf('b'), c: 'ok' });
    expect((await entriesOf(records)).map((e) => e.step)).toEqual(entries.map((e) => e.step));
    expect(entries.map((e) => e.reason)).toEqual(['collision', 'collision', 'retained']);
  });

  it('records why a username was not kept', async () => {
    const entries = await entriesOf([person('a', { username: undefined }), person('b', { username: 'has@sign' })]);
    expect(entries.map((e) => e.reason)).toEqual(['missing', 'invalid']);
  });

  it('follows the reader on conflicts and stops when the fallback or the synthetic email is taken', async () => {
    const entries = await entriesOf([person('a', { username: 'taken' })], { facts: { usernameConflicts: [{ value: 'Taken', userIds: [id(1)] }] } });
    expect(usernames(entries)).toEqual({ a: fallbackOf('a') });

    const fallbackTaken = await people([person('a', { username: undefined })], {
      facts: { usernameConflicts: [{ value: fallbackOf('a'), userIds: [id(4)] }] },
    });
    expect(fallbackTaken).toMatchObject({ kind: 'issues', issues: [{ code: 'identity-taken', refs: ['person/a'], targetIds: [id(4)] }] });

    const emailTaken = await people([person('a')], {
      facts: { emailConflicts: [{ value: `IMPORTED-${userIdOf('person/a')}@import.invalid`, userIds: [id(5)] }] },
    });
    expect(emailTaken).toMatchObject({
      kind: 'issues',
      issues: [{ code: 'identity-taken', targetIds: [id(5)], subjects: [{ kind: 'person', ref: 'person/a', name: 'a' }] }],
    });

    const addressAsName = await people([person('a', { displayName: 'a@x.invalid', username: undefined })], {
      facts: { usernameConflicts: [{ value: fallbackOf('a'), userIds: [id(4)] }] },
    });
    expect(addressAsName).toMatchObject({ issues: [{ subjects: [{ ref: 'person/a', name: null }] }] });
  });

  it('falls back a username equal to another fallback, through a chain, whatever the order', async () => {
    const records = [
      person('a', { username: undefined }),
      person('b', { username: fallbackOf('a').toUpperCase() }),
      person('c', { username: fallbackOf('b') }),
    ];
    const forward = await entriesOf(records);
    expect(usernames(forward)).toEqual({ a: fallbackOf('a'), b: fallbackOf('b'), c: fallbackOf('c') });
    expect(await entriesOf([...records].reverse())).toEqual(forward);
  });

  it('asks the reader once, with every candidate and fallback', async () => {
    const reader = peopleReader();
    await planImportPeople({ ...origin, people: [person('a', { email: 'a@x.invalid' })], mappings: [], missingAuthorHelper: true }, reader, fixedIds());
    expect(reader.readPeople).toHaveBeenCalledTimes(1);
    const [ids, names, emails] = reader.readPeople.mock.calls[0] as unknown as [string[], string[], string[]];
    expect(ids).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['a', fallbackOf('a'), `import-${userIdOf(MISSING_AUTHOR_HELPER_REF)}`]));
    expect(emails).toEqual(expect.arrayContaining(['a@x.invalid', `imported-${userIdOf('person/a')}@import.invalid`]));
  });
});

describe('import identities: missing authors and helpers (AC-13)', () => {
  it('resolves a missing author by the decision and keeps known ones', () => {
    expect(resolveImportAuthor('person/a', 'missing-person')).toBe('person/a');
    expect(resolveImportAuthor(null, 'person/b')).toBe('person/b');
    expect(resolveImportAuthor(null, 'missing-person')).toBe(MISSING_AUTHOR_HELPER_REF);
    expect(resolveImportAuthor(null, undefined)).toBeNull();
  });

  it('creates one helper person for the migration, with no membership of its own', async () => {
    const entries = await entriesOf([person('a')], { helper: true });
    const helper = entries.filter((e) => e.ref === MISSING_AUTHOR_HELPER_REF);
    expect(helper).toEqual([
      expect.objectContaining({
        reason: 'fallback',
        originalUsernameDigest: null,
        step: expect.objectContaining({ name: 'Unknown source author', username: `import-${userIdOf(MISSING_AUTHOR_HELPER_REF)}` }),
      }),
    ]);
  });
});

type RoleFacts = Awaited<ReturnType<ImportPlanTargetReader['readRoles']>>;
const roleReader = (facts: Partial<RoleFacts> = {}, reserved: string[] = ['admins']) => ({
  readRoles: jest.fn(async () => ({ roles: [], invalidRoleIds: [], occupiedNormalizedNames: [], activeCount: 0, ...facts })),
  normalizeRoleCandidate: (displayName: string) => ({
    normalizedName: displayName.trim().toLowerCase(),
    reserved: reserved.some((name) => displayName.toLowerCase().endsWith(name)),
    validPresentation: Buffer.byteLength(displayName) <= 100,
  }),
});

const sourceRole = (name: string, title = name) => ({ ref: `role/${name}` as const, name: title });
const identity = (n: number, extra: Partial<RoleIdentity> = {}): RoleIdentity => ({
  roleId: id(n),
  stateRevision: 'rev',
  displayName: `Role ${n}`,
  normalizedName: `role ${n}`,
  description: '',
  color: null,
  order: 1.5,
  membership: 'explicit',
  protected: false,
  ...extra,
});

const roles = async (
  records: ReturnType<typeof sourceRole>[],
  options: { facts?: Partial<RoleFacts>; mappings?: { role: `role/${string}`; roleId: string }[]; prefix?: string; reserved?: string[] } = {},
) => {
  const result = await planImportRoles(
    { ...origin, roles: records, mappings: options.mappings ?? [], rolePrefix: options.prefix ?? 'imp', runId: RUN_ID },
    roleReader(options.facts, options.reserved),
    fixedIds(),
  );
  if (result.kind === 'complete') for (const entry of result.value) ImportPlanSchema.shape.roles.element.parse(entry);
  return result;
};

const roleNames = async (...args: Parameters<typeof roles>) => {
  const result = await roles(...args);
  if (result.kind !== 'complete') throw new Error(JSON.stringify(result.issues));
  return result.value.map((e) => [e.ref, e.step.kind === 'role.create' ? e.step.displayName : e.step.expected.displayName, e.reason]);
};

const suffixOf = (name: string) => `#${sourceRefDigest(qualifyRef(source, `role/${name}`)).slice(0, 8)}`;

describe('import identities: roles (AC-14)', () => {
  it('prefixes new names and suffixes every member of a reserved, occupied or duplicated group', async () => {
    expect(
      await roleNames([sourceRole('a', 'Editors'), sourceRole('b', 'editors'), sourceRole('c', 'Taken'), sourceRole('d', 'admins'), sourceRole('e', 'Plain')], {
        facts: { occupiedNormalizedNames: ['imp taken'] },
        reserved: ['admins'],
      }),
    ).toEqual([
      ['role/a', `imp Editors ${suffixOf('a')}`, 'collision'],
      ['role/b', `imp editors ${suffixOf('b')}`, 'collision'],
      ['role/c', `imp Taken ${suffixOf('c')}`, 'collision'],
      ['role/d', `imp admins ${suffixOf('d')}`, 'collision'],
      ['role/e', 'imp Plain', 'retained'],
    ]);
  });

  it('suffixes a kept name that equals a suffixed one', async () => {
    const chained = `X ${suffixOf('a')}`;
    expect(await roleNames([sourceRole('a', 'X'), sourceRole('b', 'X'), sourceRole('c', chained)])).toEqual([
      ['role/a', `imp X ${suffixOf('a')}`, 'collision'],
      ['role/b', `imp X ${suffixOf('b')}`, 'collision'],
      ['role/c', `imp ${chained} ${suffixOf('c')}`, 'collision'],
    ]);
  });

  it('stops when the suffixed name still clashes, is reserved or cannot be shown', async () => {
    const stillTaken = await roles([sourceRole('a', 'X')], { facts: { occupiedNormalizedNames: ['imp x', `imp x ${suffixOf('a')}`] } });
    const reserved = await roles([sourceRole('a', 'X')], { facts: { occupiedNormalizedNames: ['imp x'] }, reserved: [suffixOf('a')] });
    const unshowable = await roles([sourceRole('a', 'x'.repeat(100))]);
    const badPrefix = await roles([sourceRole('a')], { prefix: ' imp' });
    for (const result of [stillTaken, reserved, unshowable]) {
      expect(result).toMatchObject({ kind: 'issues', issues: [{ code: 'role-name-invalid', refs: ['role/a'], subjects: [{ kind: 'role', ref: 'role/a' }] }] });
    }
    expect(badPrefix).toMatchObject({ kind: 'issues', issues: [{ code: 'role-name-invalid', field: 'rolePrefix' }] });
  });

  it('maps only a Role the reader accepts, protected ones included', async () => {
    const mappings = [{ role: 'role/a' as const, roleId: id(1) }];
    const ok = await roles([sourceRole('a')], { mappings, facts: { roles: [identity(1, { protected: true })] } });
    expect(ok).toMatchObject({ kind: 'complete', value: [{ reason: 'mapped', step: { kind: 'role.map', expected: { protected: true, order: '1.5' } } }] });
    for (const facts of [{}, { roles: [identity(1)], invalidRoleIds: [id(1)] }]) {
      expect(await roles([sourceRole('a')], { mappings, facts })).toMatchObject({
        kind: 'issues',
        issues: [{ code: 'mapped-role-unusable', targetIds: [id(1)], subjects: [{ kind: 'role', ref: 'role/a', name: 'a' }] }],
      });
    }
  });

  it.each([1.5, 1e21, -1.25e-7, -0, 0])('carries the order %p through the plan and back to the same number', async (order) => {
    const result = await roles([sourceRole('a')], { mappings: [{ role: 'role/a', roleId: id(1) }], facts: { roles: [identity(1, { order })] } });
    if (result.kind !== 'complete' || result.value[0].step.kind !== 'role.map') throw new Error('expected a mapped Role');
    const { expected } = result.value[0].step;
    expect(Object.is(decodeRoleOrder(expected.order), order)).toBe(true);
    expect(toPlannedRoleIdentity(identity(1, { order }))).toEqual(expected);
    expect(toPlannedRoleIdentity(identity(1, { order: order * 2 + 1 }))).not.toEqual(expected);
  });

  it('stops above the active Role limit', async () => {
    expect((await roles([sourceRole('a')], { facts: { activeCount: 1023 } })).kind).toBe('complete');
    expect(await roles([sourceRole('a')], { facts: { activeCount: 1024 } })).toMatchObject({
      kind: 'issues',
      issues: [{ code: 'role-limit', observed: 1025, limit: 1024, subjects: [{ kind: 'role', ref: 'role/a', name: 'a' }] }],
    });
  });
});

const createdPerson = (name: string, userId: string): PersonPlanEntry => ({
  ref: `person/${name}`,
  claimCollisionUserIds: [],
  originalUsernameDigest: null,
  step: { kind: 'person.create', userId, sourceRefDigest: 'd'.repeat(64), username: name, name, auditOperationId: id(1) },
  syntheticEmail: `${name}@import.invalid`,
  reason: 'retained',
});
const mappedPerson = (name: string, userId: string, status = 2): PersonPlanEntry => ({
  ref: `person/${name}`,
  claimCollisionUserIds: [],
  originalUsernameDigest: null,
  step: { kind: 'person.map', expected: { userId, username: name, name, emailDigest: 'e'.repeat(64), status, admin: false } },
  syntheticEmail: null,
  reason: 'mapped',
});
const createdRole = (name: string, roleId: string): RolePlanEntry => ({
  ref: `role/${name}`,
  step: {
    kind: 'role.create',
    roleId,
    stateRevision: id(2),
    displayName: name,
    normalizedName: name,
    description: '',
    color: null,
    order: '0',
    operationId: id(3),
    idempotencyKey: 'k',
  },
  reason: 'retained',
  originalNameDigest: 'd'.repeat(64),
});
const mappedRole = (name: string, roleId: string): RolePlanEntry => ({
  ref: `role/${name}`,
  step: { kind: 'role.map', expected: toPlannedRoleIdentity(identity(1, { roleId })) },
  reason: 'mapped',
  originalNameDigest: 'd'.repeat(64),
});

type Actor = Awaited<ReturnType<ImportPlanTargetReader['readActorRoles']>>;
const memberReader = (actors: Record<string, Actor> = {}, uses: Record<string, { policyId: string; path: string }[]> = {}) => ({
  readActorRoles: jest.fn(async (userId: string) => actors[userId] ?? { actor: { generation: 0, roleIds: [], createdAt: null }, relations: [] }),
  readMappedRoleUses: jest.fn(async function* (roleId: string) {
    for (const use of uses[roleId] ?? []) yield { policyId: use.policyId, headRevision: 'h', anchorPageId: null, level: 'read' as const, path: use.path };
  }),
});

const membership = (name: string | null, who: string, role: string) => ({
  ref: name === null ? null : (`roleMembership/${name}` as const),
  person: `person/${who}` as const,
  role: `role/${role}` as const,
});

const memberships = async (
  input: {
    people: PersonPlanEntry[];
    roles: RolePlanEntry[];
    memberships: ReturnType<typeof membership>[];
    explicitPolicies?: { policyId: string; bindingCount: number }[];
  },
  reader = memberReader(),
) => {
  const result = await planImportMemberships(
    { ...input, explicitPolicies: input.explicitPolicies ?? [], runId: RUN_ID, executionAt: EXECUTION_AT },
    reader,
    fixedIds(),
  );
  if (result.kind === 'complete') for (const entry of result.value.memberships) ImportPlanSchema.shape.memberships.element.parse(entry);
  return result;
};

const complete = async (...args: Parameters<typeof memberships>) => {
  const result = await memberships(...args);
  if (result.kind !== 'complete') throw new Error(JSON.stringify(result.issues));
  return result.value;
};

describe('import identities: memberships (AC-15)', () => {
  const relation = { present: true, actorGeneration: 1, createdAt: '2026-01-01T00:00:00.000Z' };

  it('merges one pair into one entry and folds the generations per person in entry order', async () => {
    const input = {
      people: [createdPerson('a', id(10)), mappedPerson('b', id(11)), mappedPerson('c', id(11))],
      roles: [createdRole('x', id(20)), createdRole('y', id(21))],
      memberships: [membership('m3', 'a', 'y'), membership('m2', 'a', 'x'), membership('m1', 'a', 'x'), membership(null, 'c', 'x'), membership('m4', 'b', 'x')],
    };
    const { memberships: entries } = await complete(input);
    expect(entries.map((e) => [e.ref, e.step.userId, e.step.before.generation, e.step.after.generation])).toEqual([
      ['roleMembership/m1', id(10), 0, 1],
      ['roleMembership/m3', id(10), 1, 2],
      ['roleMembership/m4', id(11), 0, 1],
    ]);
    expect(entries[0]).toMatchObject({ refs: ['roleMembership/m1', 'roleMembership/m2'], personRefs: ['person/a'], roleRefs: ['role/x'] });
    expect(entries[2]).toMatchObject({ personRefs: ['person/b', 'person/c'] });
    expect(entries[1].step.after.roleIds).toEqual([id(20), id(21)]);
    expect(entries[1].step.after.createdAt).toBe(EXECUTION_AT);
    expect((await complete({ ...input, memberships: [...input.memberships].reverse() })).memberships).toEqual(entries);
  });

  it('names a synthetic pair by its representatives', async () => {
    const { memberships: entries } = await complete({
      people: [createdPerson('a', id(10))],
      roles: [createdRole('x', id(20))],
      memberships: [membership(null, 'a', 'x')],
    });
    expect(entries[0].ref).toBe(`helper/membership/${sha256Hex(Buffer.from('["person/a","role/x"]'))}`);
    expect(entries[0].refs).toEqual([]);
  });

  it('leaves a held Role alone, lists the existing uses in reader order, and reports only additions', async () => {
    const reader = memberReader(
      { [id(11)]: { actor: { generation: 4, roleIds: [id(20)], createdAt: '2026-01-01T00:00:00.000Z' }, relations: [{ roleId: id(20), value: relation }] } },
      {
        [id(20)]: [{ policyId: id(41), path: '/b' }],
        [id(21)]: [
          { policyId: id(40), path: '/' },
          { policyId: id(39), path: '/a' },
        ],
      },
    );
    const { memberships: entries, uses } = await complete(
      {
        people: [mappedPerson('b', id(11), 3), createdPerson('a', id(10))],
        roles: [mappedRole('x', id(20)), mappedRole('y', id(21))],
        memberships: [membership('m1', 'b', 'x'), membership('m2', 'b', 'y'), membership('m3', 'a', 'y')],
      },
      reader,
    );
    const held = entries.find((e) => e.step.userId === id(11) && e.step.roleId === id(20));
    expect(held?.step).toMatchObject({ disposition: 'already-member', relationBefore: relation, mappedRole: true });
    expect(held?.step.after).toEqual(held?.step.before);
    expect(held?.existingPolicyPaths).toEqual(['/b']);
    const added = entries.find((e) => e.step.userId === id(11) && e.step.roleId === id(21));
    expect(added?.step).toMatchObject({ disposition: 'add', before: { generation: 4 }, after: { generation: 5, createdAt: '2026-01-01T00:00:00.000Z' } });
    expect(added?.step.existingPolicyUses.map((use) => use.policyId)).toEqual([id(40), id(39)]);
    expect(added?.step.existingPolicyUses[0]).not.toHaveProperty('path');
    expect(added?.existingPolicyPaths).toEqual(['/', '/a']);
    expect(uses.map((use) => [use.username, use.suspended, use.uses.map((u) => u.path)])).toEqual([
      ['a', true, ['/', '/a']],
      ['b', true, ['/', '/a']],
    ]);
    expect(reader.readActorRoles).toHaveBeenCalledWith(id(11), [id(20), id(21)]);
  });

  it('stops when the actor roles and the relation rows disagree', async () => {
    for (const actor of [
      { actor: { generation: 1, roleIds: [id(20)], createdAt: EXECUTION_AT }, relations: [] },
      { actor: { generation: 1, roleIds: [], createdAt: EXECUTION_AT }, relations: [{ roleId: id(20), value: relation }] },
    ]) {
      const result = await memberships(
        { people: [mappedPerson('b', id(11))], roles: [mappedRole('x', id(20))], memberships: [membership('m', 'b', 'x')] },
        memberReader({ [id(11)]: actor }),
      );
      expect(result).toMatchObject({
        kind: 'issues',
        issues: [
          {
            code: 'mapped-person-unusable',
            field: 'memberships',
            targetIds: [id(11)],
            subjects: [
              { kind: 'person', ref: 'person/b', name: 'b' },
              { kind: 'role', ref: 'role/x', name: 'Role 1' },
            ],
          },
        ],
      });
    }
  });

  it('stops above 64 Roles per person and 256 bindings per policy', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => createdRole(`r${i}`, id(100 + i)));
    const run = (count: number) =>
      memberships({
        people: [createdPerson('a', id(10))],
        roles: many(count),
        memberships: many(count).map((_, i) => membership(`m${i}`, 'a', `r${i}`)),
      });
    expect((await run(64)).kind).toBe('complete');
    const over = await run(65);
    expect(over).toMatchObject({ kind: 'issues', issues: [{ code: 'role-limit', observed: 65, limit: 64 }] });
    const subjects = over.kind === 'issues' ? over.issues[0].subjects : [];
    expect(subjects.map((s) => s.kind)).toEqual(['person', ...Array<string>(65).fill('role')]);
    const policies = await memberships({ people: [], roles: [], memberships: [], explicitPolicies: [{ policyId: id(1), bindingCount: 257 }] });
    expect(policies).toMatchObject({ kind: 'issues', issues: [{ code: 'role-limit', observed: 257, limit: 256, targetIds: [id(1)], subjects: [] }] });
    expect((await memberships({ people: [], roles: [], memberships: [], explicitPolicies: [{ policyId: id(1), bindingCount: 256 }] })).kind).toBe('complete');
  });
});

describe('import identities: protected output (AC-3)', () => {
  it('uses the fallback name for a display name or username holding an address, and keeps no address', async () => {
    const [entry] = await entriesOf([
      person('a', { displayName: 'sentinel@example.invalid', username: 'sentinel@example.invalid', email: 'sentinel@example.invalid' }),
    ]);
    expect(entry.step).toMatchObject({ kind: 'person.create', username: `import-${userIdOf('person/a')}`, name: expect.stringMatching(/^Imported person /) });
    expect(JSON.stringify(entry)).not.toContain('sentinel');
  });

  it('records an email claim without the address', async () => {
    const [entry] = await entriesOf([person('a', { email: 'sentinel@example.invalid' })], {
      facts: { emailConflicts: [{ value: 'sentinel@example.invalid', userIds: [id(3)] }] },
    });
    expect(entry.claimCollisionUserIds).toEqual([id(3)]);
    expect(JSON.stringify(entry)).not.toContain('sentinel');
  });

  it('projects an invalid bundle without bodies, addresses or diagnostic text, keeping the counts by code', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'identities-ac3-'));
    try {
      const spec = baseSpec();
      const records = [
        ...spec.records.filter((record) => !('id' in record)),
        historyAccessNote('p2'),
        note('sentinel-note', {
          subject: 'body-conversion',
          scope: 'entity',
          information: 'transformed',
          disposition: 'requires-decision',
          sourceRef: 'revision/p1-1' as never,
          message: 'sentinel-message-secret',
          sourceLocation: 'sentinel-location-secret',
          conversion: { kind: 'static', policy: 'sentinel-policy-secret' },
        }),
        // A second policy of one subject makes the bundle invalid.
        spec.records.find((record) => record.kind === 'policy') as never,
      ];
      await sealSpec(path.join(root, 'bundle'), { ...spec, records });
      const report = await validateBundle({ kind: 'sealed', dir: path.join(root, 'bundle') });
      expect(report.status).toBe('invalid');
      const projected = projectValidationReport(report);
      expect(projected.diagnosticCountsComplete).toBe(report.diagnosticCountsComplete);
      expect(projected.diagnosticCountsByCode).toEqual(report.diagnosticCountsByCode);
      expect(projected.diagnosticCountsByCode.length).toBeGreaterThan(0);
      for (const text of [JSON.stringify(projected), formatImportPlanReport(projected, 'ja'), formatImportPlanReport(projected, 'en')]) {
        expect(text).not.toMatch(/secret|alice\.sentinel|alice@example|"old"/);
      }
      // The identifiers and codes a fix needs stay.
      expect(formatImportPlanReport(projected, 'en')).toContain('policy');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

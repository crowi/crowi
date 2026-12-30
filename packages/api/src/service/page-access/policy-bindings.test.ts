import type { Types } from 'mongoose';
import { type CanonicalPageAccessBinding, canonicalizeBindings, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { insertHeadedPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { createRole } from 'src/models/role';
import { compareAndSetRoleIds, readUserAuthorizationState } from 'src/models/user-authorization-state';
import {
  binding,
  captureQueries,
  clearCollections,
  collectionOf,
  expectRedactedOperationalError,
  failQueriesOf,
  hexOf,
  makeUser,
  newDriverFailure,
  newId,
  publishPolicy,
  readPreferenceMode,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as bootstrapModule from './access-policy-bootstrap';
import {
  checkPageAccessBindingShapes,
  createSnapshot,
  MAX_BINDINGS_PER_POLICY,
  type SnapshotScope,
  validatePageAccessBindings,
  validateRecoveryManagerAddition,
} from './policy-bindings';

const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;

const makeRole = async (): Promise<Types.ObjectId> => {
  const created = await createRole(crowi, { displayName: `bindings-role-${hexOf(newId())}` });
  if (created.kind !== 'created') throw new Error('role');
  return created.role._id;
};

const join = async (roleId: Types.ObjectId, userId: Types.ObjectId) => {
  const state = await readUserAuthorizationState(crowi, userId);
  const result = await compareAndSetRoleIds(crowi, {
    kind: 'add-only',
    operationId: newId(),
    userId,
    expectedGeneration: state.generation,
    next: [...state.roleIds, roleId],
  });
  if (result.kind !== 'accepted') throw new Error('join');
};

const validated = async (bindings: ReturnType<typeof binding>[]) => {
  const result = await validatePageAccessBindings(crowi, bindings);
  if (result.kind !== 'ok') throw new Error(`invalid: ${JSON.stringify(result)}`);
  return result;
};

const snapshotInput = async (bindings: ReturnType<typeof binding>[], over: Record<string, unknown> = {}) => {
  const result = await validated(bindings);
  return {
    result,
    input: {
      policyId: newId(),
      policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
      ownerOperationId: newId() as Types.ObjectId | null,
      expectedHeadRevision: null as LowercaseObjectIdHex | null,
      bindings: result.bindings,
      scope: { kind: 'page' as const, anchorPageId: newId(), publisher: 'system' } as SnapshotScope,
      confirmation: { destructive: false } as { destructive: false } | { destructive: true; digest: never; reason: never },
      ...over,
    },
  };
};

const KEYS = { role: 'a'.repeat(24), user: 'b'.repeat(24) };

describe('policy bindings', () => {
  it('AC-5: a link claim may hold read, comment or edit, never manage — refused by index and fixed code', async () => {
    const owner = await makeUser(crowi);
    for (const level of ['read', 'comment', 'edit']) {
      const ok = await validatePageAccessBindings(crowi, [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', level)]);
      expect({ level, kind: ok.kind }).toEqual({ level, kind: 'ok' });
    }
    const refused = await validatePageAccessBindings(crowi, [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', 'manage')]);
    expect(refused).toEqual({ kind: 'invalid', errors: [{ index: 1, code: 'link-claimant-manage-not-allowed' }] });
  });

  it('AC-07: checkPageAccessBindingShapes agrees with the shape errors validatePageAccessBindings reports and issues no query', async () => {
    const owner = await makeUser(crowi);
    const cases = [
      [],
      [binding('linkClaimant', '*', 'manage')],
      [{ principalType: 'linkClaimant', principalId: 'x', level: 'read' }],
      [binding('user', owner._id, 'manage'), binding('user', owner._id, 'read')],
      [binding('role', newId(), 'none')],
      [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', 'edit')],
    ];
    const shapes = cases.map((input) => {
      const queries = captureQueries();
      const shape = checkPageAccessBindingShapes(input);
      queries.restore();
      expect(queries.records).toEqual([]);
      return shape;
    });
    for (const [i, input] of cases.entries()) {
      const shape = shapes[i];
      const full = await validatePageAccessBindings(crowi, input);
      if (shape.kind === 'ok') expect(full.kind).toBe('ok');
      else expect(full).toEqual(shape);
    }
  });

  afterEach(async () => {
    await clearCollections('userauthorizationstates');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  });

  describe('canonical serialization', () => {
    it('matches canonical serialization golden vectors for role user linkClaimant and none override', () => {
      const bindings: CanonicalPageAccessBinding[] = [
        { principalType: 'user', principalId: KEYS.user as LowercaseObjectIdHex, level: 'none' },
        { principalType: 'linkClaimant', principalId: '*', level: 'read' },
        { principalType: 'role', principalId: KEYS.role as LowercaseObjectIdHex, level: 'edit' },
      ];
      const canonical = canonicalizeBindings(bindings);
      expect(new TextDecoder().decode(canonical.bytes)).toBe(
        '[["linkClaimant","*","read"],["role","aaaaaaaaaaaaaaaaaaaaaaaa","edit"],["user","bbbbbbbbbbbbbbbbbbbbbbbb","none"]]',
      );
      expect(canonical.digest).toBe('657116b6c1b8623a95ee70b201d7ee8707eaa25cf4480d910b9506b19378d7fc');
      expect(canonical.principalKeys).toEqual(['linkClaimant', `role:${KEYS.role}`, `user:${KEYS.user}`]);
      expect(canonicalizeBindings([{ principalType: 'role', principalId: KEYS.role as LowercaseObjectIdHex, level: 'manage' }]).digest).toBe(
        'bf1422292124d67e1de970ff24acda86ed7c1325e68de452dddfc0844710312e',
      );
    });

    it('produces the same digest for reordered bindings and a different digest for different semantics', async () => {
      const [u1, u2] = [await makeUser(crowi), await makeUser(crowi)];
      const role = await makeRole();
      const a = await validated([
        binding('user', u1._id, 'manage'),
        binding('role', role, 'read'),
        binding('user', u2._id, 'none'),
        binding('linkClaimant', '*', 'read'),
      ]);
      const b = await validated([
        binding('linkClaimant', '*', 'read'),
        binding('user', u2._id, 'none'),
        binding('role', role, 'read'),
        binding('user', u1._id, 'manage'),
      ]);
      expect(b.digest).toBe(a.digest);
      expect(Buffer.from(b.canonicalBytes).equals(Buffer.from(a.canonicalBytes))).toBe(true);
      expect(b.principalKeys).toEqual(a.principalKeys);
      expect(b.principalKeys).toEqual([...a.principalKeys].sort());

      const lower = await validated([
        binding('user', u1._id, 'manage'),
        binding('role', role, 'comment'),
        binding('user', u2._id, 'none'),
        binding('linkClaimant', '*', 'read'),
      ]);
      expect(lower.digest).not.toBe(a.digest);
    });
  });

  describe('validation', () => {
    it('rejects malformed duplicate inactive and illegal bindings by index without echoing values', async () => {
      const user = await makeUser(crowi);
      const suspended = await makeUser(crowi, { status: 3 });
      const role = await makeRole();
      const good = binding('user', user._id, 'manage');
      const cases: [string, ReturnType<typeof binding>[], number, string][] = [
        ['uppercase hex', [good, { principalType: 'role', principalId: hexOf(role).toUpperCase(), level: 'read' }], 1, 'invalid-principal-id'],
        ['short id', [good, { principalType: 'user', principalId: 'abc', level: 'read' }], 1, 'invalid-principal-id'],
        ['unknown type', [good, { principalType: 'group', principalId: hexOf(role), level: 'read' }], 1, 'invalid-principal-type'],
        ['unknown level', [good, binding('role', role, 'superuser')], 1, 'invalid-level'],
        ['none on a role', [good, binding('role', role, 'none')], 1, 'none-not-allowed'],
        ['none on linkClaimant', [good, binding('linkClaimant', '*', 'none')], 1, 'none-not-allowed'],
        ['linkClaimant id', [good, { principalType: 'linkClaimant', principalId: hexOf(role), level: 'read' }], 1, 'invalid-link-claimant-id'],
        ['manage on linkClaimant', [good, binding('linkClaimant', '*', 'manage')], 1, 'link-claimant-manage-not-allowed'],
        ['duplicate principal', [good, binding('user', user._id, 'read')], 1, 'duplicate-principal'],
        ['suspended user', [good, binding('user', suspended._id, 'read')], 1, 'inactive-principal'],
        ['missing user', [good, binding('user', newId(), 'read')], 1, 'inactive-principal'],
        ['missing role', [good, binding('role', newId(), 'read')], 1, 'inactive-principal'],
      ];
      for (const [label, bindings, index, code] of cases) {
        const result = await validatePageAccessBindings(crowi, bindings);
        expect({ label, result }).toEqual({ label, result: { kind: 'invalid', errors: [{ index, code }] } });
        expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{24}/);
      }
      expect(await validatePageAccessBindings(crowi, [])).toMatchObject({ kind: 'invalid' });
      const many = Array.from({ length: MAX_BINDINGS_PER_POLICY + 1 }, () => binding('user', newId(), 'read'));
      expect(await validatePageAccessBindings(crowi, many)).toEqual({ kind: 'limit-exceeded', limit: 256 });

      // Every error is reported, in input order, not just the first.
      const both = await validatePageAccessBindings(crowi, [
        binding('role', newId(), 'read'),
        good,
        binding('user', newId(), 'read'),
        binding('role', role, 'none'),
      ]);
      expect(both).toEqual({
        kind: 'invalid',
        errors: [{ index: 3, code: 'none-not-allowed' }],
      });
      const inactiveOnly = await validatePageAccessBindings(crowi, [binding('role', newId(), 'read'), good, binding('user', newId(), 'read')]);
      expect(inactiveOnly).toEqual({
        kind: 'invalid',
        errors: [
          { index: 0, code: 'inactive-principal' },
          { index: 2, code: 'inactive-principal' },
        ],
      });
    });

    it('requires the everyone binding only for the root scope, with a fixed code at index 0', async () => {
      const user = await makeUser(crowi);
      const everyone = await everyoneId();
      const withoutEveryone = [binding('user', user._id, 'manage')];
      const withEveryone = [binding('user', user._id, 'manage'), binding('role', everyone, 'read')];

      expect(await validatePageAccessBindings(crowi, withoutEveryone, { scope: { kind: 'root' } })).toEqual({
        kind: 'invalid',
        errors: [{ index: 0, code: 'everyone-required' }],
      });
      expect(await validatePageAccessBindings(crowi, withEveryone, { scope: { kind: 'root' } })).toMatchObject({ kind: 'ok' });
      // A page policy may leave everyone out.
      expect(await validatePageAccessBindings(crowi, withoutEveryone)).toMatchObject({ kind: 'ok' });
      expect(await validatePageAccessBindings(crowi, withoutEveryone, { scope: { kind: 'page', anchorPageId: newId() } })).toMatchObject({ kind: 'ok' });
      // The missing everyone is reported alongside the per-binding errors, in index order.
      expect(await validatePageAccessBindings(crowi, [...withoutEveryone, binding('role', newId(), 'read')], { scope: { kind: 'root' } })).toEqual({
        kind: 'invalid',
        errors: [
          { index: 0, code: 'everyone-required' },
          { index: 1, code: 'inactive-principal' },
        ],
      });
    });

    it('requires an effective manage witness after exact-user overrides for actionable managers', async () => {
      const [u1, u2] = [await makeUser(crowi), await makeUser(crowi)];
      const role = await makeRole();
      await join(role, u1._id);

      // An exact-user MANAGE binding on an active user is itself actionable.
      const exact = await validated([binding('user', u1._id, 'manage')]);
      expect(exact.actionableManagers).toEqual([`user:${hexOf(u1._id)}`]);
      // A Role MANAGE binding is actionable through an active member with no exact override on this policy.
      const viaRole = await validated([binding('role', role, 'manage')]);
      expect(viaRole.actionableManagers).toEqual([`role:${hexOf(role)}`]);
      // ...but not when the only member is overridden below MANAGE by an exact-user binding.
      const overridden = await validated([binding('role', role, 'manage'), binding('user', u1._id, 'read')]);
      expect(overridden.actionableManagers).toEqual([]);
      // Another member without an override restores it.
      await join(role, u2._id);
      expect((await validated([binding('role', role, 'manage'), binding('user', u1._id, 'read')])).actionableManagers).toEqual([`role:${hexOf(role)}`]);
      // A binding below MANAGE, or a linkClaimant, never counts.
      expect((await validated([binding('role', role, 'edit'), binding('linkClaimant', '*', 'read')])).actionableManagers).toEqual([]);
    });

    it('accepts everyone manage without confirmation when an active user has no authorization state row', async () => {
      await collectionOf('users').deleteMany({});
      const only = await makeUser(crowi);
      const everyone = await everyoneId();
      expect(await collectionOf('userauthorizationstates').countDocuments({ userId: only._id })).toBe(0);

      const { result, input } = await snapshotInput([binding('role', everyone, 'manage')]);
      expect(result.actionableManagers).toEqual([`role:${hexOf(everyone)}`]);
      const created = await createSnapshot(crowi, input);
      expect(created.kind).toBe('complete');
    });

    it('returns no actionable manager when every active user has an exact-user none override', async () => {
      await collectionOf('users').deleteMany({});
      const [u1, u2] = [await makeUser(crowi), await makeUser(crowi)];
      const everyone = await everyoneId();
      const result = await validated([binding('role', everyone, 'manage'), binding('user', u1._id, 'none'), binding('user', u2._id, 'none')]);
      expect(result.actionableManagers).toEqual([]);
      // With one active user left un-overridden the everyone binding is actionable again.
      const u3 = await makeUser(crowi);
      expect(
        (await validated([binding('role', everyone, 'manage'), binding('user', u1._id, 'none'), binding('user', u2._id, 'none')])).actionableManagers,
      ).toEqual([`role:${hexOf(everyone)}`]);
      expect(u3._id).toBeDefined();
    });

    it('finds an active manage witness through canonical role ids and the sanctioned bounded read', async () => {
      const role = await makeRole();
      const active = await makeUser(crowi);
      const suspended = await makeUser(crowi, { status: 3 });
      await join(role, suspended._id);
      expect((await validated([binding('role', role, 'manage')])).actionableManagers).toEqual([]);

      await join(role, active._id);
      const recorded = captureQueries();
      const withWitness = await validated([binding('role', role, 'manage')]);
      recorded.restore();
      expect(withWitness.actionableManagers).toEqual([`role:${hexOf(role)}`]);
      // The witness read is the bounded, primary-pinned state query followed by the numeric-status user check.
      const stateRead = recorded.records.find((r) => r.model === 'UserAuthorizationState' && r.op === 'find');
      expect(stateRead?.filter).toMatchObject({ roleIds: role });
      expect(stateRead?.options).toMatchObject({ limit: 50, sort: { userId: 1 } });
      expect(readPreferenceMode(stateRead as never)).toBe('primary');
      const userRead = recorded.records.filter((r) => r.model === 'User').at(-1);
      expect(userRead?.filter).toMatchObject({ status: 2 });
      expect(readPreferenceMode(userRead as never)).toBe('primary');
    });

    it('excludes an exact-user none principal and returns no role manage witness', async () => {
      const role = await makeRole();
      const member = await makeUser(crowi);
      await join(role, member._id);
      const result = await validated([binding('role', role, 'manage'), binding('user', member._id, 'none')]);
      expect(result.actionableManagers).toEqual([]);
    });
  });

  describe('driver failures', () => {
    it('maps a User query failure during exact-user validation to a redacted operational error', async () => {
      const user = await makeUser(crowi);
      const injected = newDriverFailure();
      const failure = failQueriesOf('User', injected);
      const error = await validatePageAccessBindings(crowi, [binding('user', user._id, 'read')]).catch((e: unknown) => e);
      failure.restore();
      expectRedactedOperationalError(error, injected);
    });

    it('maps a User query failure during manager evaluation, through validation and createSnapshot, to a redacted operational error', async () => {
      const user = await makeUser(crowi);
      const { input } = await snapshotInput([binding('user', user._id, 'manage')]);
      const injected = newDriverFailure();
      const failure = failQueriesOf('User', injected);
      const viaCreate = await createSnapshot(crowi, input).catch((e: unknown) => e);
      const viaValidate = await validatePageAccessBindings(crowi, [binding('user', user._id, 'manage')]).catch((e: unknown) => e);
      failure.restore();
      expectRedactedOperationalError(viaCreate, injected);
      expectRedactedOperationalError(viaValidate, injected);
      // The failure stopped the operation before it claimed anything.
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: input.policyId })).toBe(0);
    });
  });

  describe('createSnapshot gates', () => {
    it('does not claim a manifest when no actionable manager has no destructive confirmation and returns the canonical digest and reason', async () => {
      const role = await makeRole();
      const { result, input } = await snapshotInput([binding('role', role, 'manage')]);
      expect(result.actionableManagers).toEqual([]);

      for (const confirmation of [{ destructive: false } as const, undefined as never]) {
        const outcome = await createSnapshot(crowi, { ...input, confirmation });
        expect(outcome).toEqual({ kind: 'destructive-confirmation-required', digest: result.digest, reason: 'no-actionable-manager' });
      }
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: input.policyId })).toBe(0);
      expect(await collectionOf('pageaccessgrants').countDocuments({ policyId: input.policyId })).toBe(0);
    });

    it('rejects a mismatched destructive digest before manifest claim', async () => {
      const role = await makeRole();
      const { result, input } = await snapshotInput([binding('role', role, 'manage')]);
      const outcome = await createSnapshot(crowi, {
        ...input,
        confirmation: { destructive: true, digest: 'e'.repeat(64) as never, reason: 'no-actionable-manager' },
      });
      expect(outcome).toEqual({ kind: 'destructive-confirmation-required', digest: result.digest, reason: 'no-actionable-manager' });
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: input.policyId })).toBe(0);
    });

    it('creates the snapshot under a named manifest _id and writes no grant when the _id differs', async () => {
      const manager = await makeUser(crowi);
      const manifestId = newId();
      const { input } = await snapshotInput([binding('user', manager._id, 'manage')], { manifestId });
      expect((await createSnapshot(crowi, input)).kind).toBe('complete');
      expect((await collectionOf('pageaccesssnapshotmanifests').findOne({ policyId: input.policyId }))?._id).toEqual(manifestId);
      const grantCount = () => collectionOf('pageaccessgrants').countDocuments({});
      const before = await grantCount();

      expect(await createSnapshot(crowi, { ...input, manifestId: newId() })).toEqual({ kind: 'conflict', reason: 'different-id' });
      const { input: other } = await snapshotInput([binding('user', manager._id, 'manage')], { manifestId });
      expect(await createSnapshot(crowi, other)).toEqual({ kind: 'conflict', reason: 'different-id' });
      expect(await grantCount()).toBe(before);
    });

    it('publishes a zero-manager snapshot only with destructive confirmation and the matching canonical digest', async () => {
      const role = await makeRole();
      const { result, input } = await snapshotInput([binding('role', role, 'manage')]);
      const outcome = await createSnapshot(crowi, {
        ...input,
        confirmation: { destructive: true, digest: result.digest as never, reason: 'no-actionable-manager' },
      });
      expect(outcome).toMatchObject({ kind: 'complete', ref: { policyId: input.policyId, digest: result.digest, bindingCount: 1 } });
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: input.policyId })).toBe(1);
    });

    it('prevents public producers from forging trusted bootstrap and still requires confirmation for an ordinary zero-manager policy', async () => {
      // The bootstrap module exposes only its fixed-effect coordinator; the exemption function is not importable.
      expect(Object.keys(bootstrapModule).sort()).toEqual(['AccessPolicyBootstrapError', 'ensureAccessPolicyBootstrap']);
      // An ordinary producer offering the exact everyone:manage binding for a NEW root still needs confirmation
      // when nobody could act on it: the exemption is not a property of the input.
      await collectionOf('users').deleteMany({});
      const everyone = await everyoneId();
      const { input } = await snapshotInput([binding('role', everyone, 'manage')], {
        scope: { kind: 'page', anchorPageId: newId(), publisher: 'system' },
        ownerOperationId: null,
      });
      const outcome = await createSnapshot(crowi, { ...input, confirmation: { destructive: false } });
      expect(outcome).toMatchObject({ kind: 'destructive-confirmation-required', reason: 'no-actionable-manager' });
    });

    it('rejects bootstrap exemption for an existing root extra or missing bindings and a nonnull owner', async () => {
      // The exemption is private to the boot coordinator; from outside, the same shapes need a confirmation.
      expect(Object.keys(bootstrapModule).sort()).toEqual(['AccessPolicyBootstrapError', 'ensureAccessPolicyBootstrap']);
      await collectionOf('users').deleteMany({});
      const everyone = await everyoneId();
      const spare = await makeRole();

      // 1. The root already exists: publishing everyone:manage again, with nobody to act on it, is not exempt.
      const existing = await readPolicyByScope(crowi, { kind: 'root' });
      const again = await snapshotInput([binding('role', everyone, 'manage')], {
        scope: { kind: 'root' },
        policyId: (existing as { _id: Types.ObjectId })._id,
        expectedHeadRevision: (existing as { headRevision: LowercaseObjectIdHex }).headRevision,
        ownerOperationId: null,
      });
      expect(await createSnapshot(crowi, { ...again.input, confirmation: { destructive: false } })).toMatchObject({
        kind: 'destructive-confirmation-required',
        reason: 'no-actionable-manager',
      });

      // 2. An extra binding (a second Role) is not the exact everyone:manage the exemption recognizes.
      const extra = await snapshotInput([binding('role', everyone, 'manage'), binding('role', spare, 'read')], { ownerOperationId: null });
      expect(await createSnapshot(crowi, { ...extra.input, confirmation: { destructive: false } })).toMatchObject({
        kind: 'destructive-confirmation-required',
      });

      // 3. A missing binding set is invalid before any snapshot exists.
      expect(await validatePageAccessBindings(crowi, [])).toMatchObject({ kind: 'invalid' });

      // 4. A durable (non-null) owner is never exempt.
      const owned = await snapshotInput([binding('role', everyone, 'manage')], { ownerOperationId: newId() });
      expect(await createSnapshot(crowi, { ...owned.input, confirmation: { destructive: false } })).toMatchObject({
        kind: 'destructive-confirmation-required',
        reason: 'no-actionable-manager',
      });
      for (const attempt of [again, extra, owned]) {
        expect(
          await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: attempt.input.policyId, policyRevision: attempt.input.policyRevision }),
        ).toBe(0);
      }
    });

    it('rejects root everyone manage to exact user manage without confirmation and returns root everyone lowered', async () => {
      // The boot policy is the predecessor: root grants `everyone: manage`.
      const manager = await makeUser(crowi);
      const { result, input } = await snapshotInput([binding('user', manager._id, 'manage')], { scope: { kind: 'root' } });
      expect(result.actionableManagers).toHaveLength(1);
      const rootBefore = await readPolicyByScope(crowi, { kind: 'root' });
      expect(rootBefore).not.toBeNull();

      const required = await createSnapshot(crowi, {
        ...input,
        policyId: (rootBefore as { _id: Types.ObjectId })._id,
        expectedHeadRevision: (rootBefore as { headRevision: LowercaseObjectIdHex }).headRevision,
        confirmation: { destructive: false },
      });
      expect(required).toEqual({ kind: 'destructive-confirmation-required', digest: result.digest, reason: 'root-everyone-lowered' });
      expect(
        await collectionOf('pageaccesssnapshotmanifests').countDocuments({
          policyId: (rootBefore as { _id: Types.ObjectId })._id,
          policyRevision: input.policyRevision,
        }),
      ).toBe(0);

      const confirmed = await createSnapshot(crowi, {
        ...input,
        policyId: (rootBefore as { _id: Types.ObjectId })._id,
        expectedHeadRevision: (rootBefore as { headRevision: LowercaseObjectIdHex }).headRevision,
        confirmation: { destructive: true, digest: result.digest as never, reason: 'root-everyone-lowered' },
      });
      expect(confirmed.kind).toBe('complete');
    });

    it('D-6 の同じ digest で root-everyone-lowered 確認後に no-actionable-manager へ変化すると拒否、正しい理由で成功', async () => {
      // The root's predecessor grants `everyone: manage`; replacing it with one exact manager lowers everyone.
      const manager = await makeUser(crowi);
      const rootBefore = (await readPolicyByScope(crowi, { kind: 'root' })) as { _id: Types.ObjectId; headRevision: LowercaseObjectIdHex };
      const { result, input } = await snapshotInput([binding('user', manager._id, 'manage')], {
        scope: { kind: 'root' },
        policyId: rootBefore._id,
        expectedHeadRevision: rootBefore.headRevision,
      });
      expect(await createSnapshot(crowi, { ...input, confirmation: { destructive: false } })).toEqual({
        kind: 'destructive-confirmation-required',
        digest: result.digest,
        reason: 'root-everyone-lowered',
      });

      // Between the confirmation and the submit the only manager stops being active: the same bindings now leave nobody able to manage.
      await collectionOf('users').updateOne({ _id: manager._id }, { $set: { status: 3 } });
      const shown = { destructive: true as const, digest: result.digest as never, reason: 'root-everyone-lowered' as const };
      expect(await createSnapshot(crowi, { ...input, confirmation: shown })).toEqual({
        kind: 'destructive-confirmation-required',
        digest: result.digest,
        reason: 'no-actionable-manager',
      });
      // Nothing was claimed for the confirmation given for the other reason.
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: rootBefore._id, policyRevision: input.policyRevision })).toBe(0);

      // Confirming the reason that now applies, with the same digest, succeeds.
      const confirmed = await createSnapshot(crowi, { ...input, confirmation: { ...shown, reason: 'no-actionable-manager' } });
      expect(confirmed.kind).toBe('complete');
    });

    it('D-6 の確認理由の優先順と snapshot 再開', async () => {
      // A root replacement that both leaves nobody able to manage and lowers everyone reports the first reason only.
      await collectionOf('users').deleteMany({});
      const role = await makeRole();
      const rootBefore = (await readPolicyByScope(crowi, { kind: 'root' })) as { _id: Types.ObjectId; headRevision: LowercaseObjectIdHex };
      const { result, input } = await snapshotInput([binding('role', role, 'manage')], {
        scope: { kind: 'root' },
        policyId: rootBefore._id,
        expectedHeadRevision: rootBefore.headRevision,
      });
      expect(await createSnapshot(crowi, { ...input, confirmation: { destructive: false } })).toEqual({
        kind: 'destructive-confirmation-required',
        digest: result.digest,
        reason: 'no-actionable-manager',
      });
      // The lower-priority reason does not cover it.
      expect(
        (await createSnapshot(crowi, { ...input, confirmation: { destructive: true, digest: result.digest as never, reason: 'root-everyone-lowered' } })).kind,
      ).toBe('destructive-confirmation-required');
      // The confirmed snapshot completes, and the same owner resumes it to the same ref.
      const confirmation = { destructive: true as const, digest: result.digest as never, reason: 'no-actionable-manager' as const };
      const first = await createSnapshot(crowi, { ...input, confirmation });
      if (first.kind !== 'complete') throw new Error('expected complete');
      expect(await createSnapshot(crowi, { ...input, confirmation })).toEqual({ kind: 'complete', ref: first.ref });
    });

    it('judges the root by its stored identity so a page scope declared for the root policy id cannot skip the confirmation', async () => {
      const manager = await makeUser(crowi);
      const rootBefore = (await readPolicyByScope(crowi, { kind: 'root' })) as { _id: Types.ObjectId; headRevision: LowercaseObjectIdHex };
      const { result, input } = await snapshotInput([binding('user', manager._id, 'manage')], {
        policyId: rootBefore._id,
        expectedHeadRevision: rootBefore.headRevision,
        scope: { kind: 'page', anchorPageId: newId(), publisher: 'system' },
      });

      expect(await createSnapshot(crowi, { ...input, confirmation: { destructive: false } })).toEqual({
        kind: 'destructive-confirmation-required',
        digest: result.digest,
        reason: 'root-everyone-lowered',
      });
      expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: rootBefore._id, policyRevision: input.policyRevision })).toBe(0);

      const confirmed = await createSnapshot(crowi, {
        ...input,
        confirmation: { destructive: true, digest: result.digest as never, reason: 'root-everyone-lowered' },
      });
      expect(confirmed.kind).toBe('complete');
    });

    it('does not require destructive confirmation for the same everyone lowering on a nonroot policy', async () => {
      const manager = await makeUser(crowi);
      const everyone = await everyoneId();
      const first = await publishPolicy(crowi, [binding('role', everyone, 'manage'), binding('user', manager._id, 'manage')]);
      const { input } = await snapshotInput([binding('user', manager._id, 'manage')], {
        policyId: first._id,
        expectedHeadRevision: first.headRevision,
        scope: { kind: 'page', anchorPageId: first.anchorPageId as Types.ObjectId, publisher: 'system' },
      });
      expect((await createSnapshot(crowi, { ...input, confirmation: { destructive: false } })).kind).toBe('complete');
    });

    it('pins manifest and grant readback to primary driver options', async () => {
      const manager = await makeUser(crowi);
      const { input } = await snapshotInput([binding('user', manager._id, 'manage')]);
      const recorded = captureQueries();
      const outcome = await createSnapshot(crowi, { ...input, confirmation: { destructive: false } });
      recorded.restore();
      expect(outcome.kind).toBe('complete');
      const reads = recorded.records.filter(
        (r) => ['PageAccessGrant', 'PageAccessSnapshotManifest'].includes(r.model) && (r.op === 'find' || r.op === 'findOne'),
      );
      expect(reads.length).toBeGreaterThanOrEqual(1);
      for (const read of reads) expect(readPreferenceMode(read)).toBe('primary');
    });

    it('resumes a durable nonnull owner after manifest completion through already complete and proceeds to publish', async () => {
      const manager = await makeUser(crowi);
      const { input } = await snapshotInput([binding('user', manager._id, 'manage')]);
      const first = await createSnapshot(crowi, { ...input, confirmation: { destructive: false } });
      if (first.kind !== 'complete') throw new Error('first');

      // Crash after the manifest completed and before the policy was published: the same durable operation resumes.
      const resumed = await createSnapshot(crowi, { ...input, confirmation: { destructive: false } });
      expect(resumed).toEqual({ kind: 'complete', ref: first.ref });
      const published = await insertHeadedPolicy(crowi, {
        policyId: input.policyId,
        scope: input.scope,
        snapshotRef: resumed.kind === 'complete' ? resumed.ref : first.ref,
      });
      expect(published.kind).toBe('inserted');

      // A snapshot with no owner is never resumed after completing.
      const orphan = await snapshotInput([binding('user', manager._id, 'manage')], { ownerOperationId: null });
      expect((await createSnapshot(crowi, { ...orphan.input, confirmation: { destructive: false } })).kind).toBe('complete');
      expect(await createSnapshot(crowi, { ...orphan.input, confirmation: { destructive: false } })).toEqual({
        kind: 'conflict',
        reason: 'null-owner-no-resume',
      });

      // Different owner or different content on the same identity is a conflict, not a takeover.
      expect(await createSnapshot(crowi, { ...input, ownerOperationId: newId(), confirmation: { destructive: false } })).toEqual({
        kind: 'conflict',
        reason: 'different-owner',
      });
      const otherUser = await makeUser(crowi);
      const differentBindings = await validated([binding('user', otherUser._id, 'manage')]);
      expect(await createSnapshot(crowi, { ...input, bindings: differentBindings.bindings, confirmation: { destructive: false } })).toEqual({
        kind: 'conflict',
        reason: 'different-digest',
      });
    });
  });

  describe('repair限定producerは履歴bindingを保持、新規inactiveを拒否、通常validatorは全inactiveを従来どおり拒否、leaf 8 P-4のlinkClaimant制限維持', () => {
    it('keeps the verified predecessor bindings of inactive principals while only the selected principal must be active', async () => {
      const manager = await makeUser(crowi);
      const reader = await makeUser(crowi);
      const fresh = await makeUser(crowi);
      const head = await publishPolicy(crowi, [
        binding('user', manager._id, 'manage'),
        binding('user', reader._id, 'read'),
        binding('linkClaimant', '*', 'read'),
      ]);
      // The manager and the reader are suspended since the snapshot was published.
      await collectionOf('users').updateMany({ _id: { $in: [manager._id, reader._id] } }, { $set: { status: 4 } });

      // The ordinary producer refuses every inactive principal, as before.
      const ordinary = await validatePageAccessBindings(crowi, [binding('user', manager._id, 'manage'), binding('user', fresh._id, 'manage')]);
      expect(ordinary).toMatchObject({ kind: 'invalid', errors: [{ index: 0, code: 'inactive-principal' }] });

      // The repair producer keeps them as verified history and adds the active one.
      const repaired = await validateRecoveryManagerAddition(crowi, { policyId: head._id, principalType: 'user', principalId: fresh._id });
      if (repaired.kind !== 'ok') throw new Error(`expected ok, got ${repaired.kind}`);
      expect(repaired.bindings.map((b) => `${b.principalType}:${b.principalId}:${b.level}`).sort()).toEqual(
        [`user:${hexOf(manager._id)}:manage`, `user:${hexOf(reader._id)}:read`, 'linkClaimant:*:read', `user:${hexOf(fresh._id)}:manage`].sort(),
      );
      // A suspended principal is never the one it adds.
      expect(await validateRecoveryManagerAddition(crowi, { policyId: head._id, principalType: 'user', principalId: manager._id })).toEqual({
        kind: 'inactive-principal',
      });
      // The expected head is pinned when given.
      expect(
        await validateRecoveryManagerAddition(crowi, {
          policyId: head._id,
          expectedRevision: hexOf(newId()) as LowercaseObjectIdHex,
          principalType: 'user',
          principalId: fresh._id,
        }),
      ).toEqual({ kind: 'stale' });
      // The link-claimant cap still holds for every ordinary producer.
      expect(await validatePageAccessBindings(crowi, [binding('linkClaimant', '*', 'manage'), binding('user', fresh._id, 'manage')])).toMatchObject({
        kind: 'invalid',
        errors: [{ index: 0, code: 'link-claimant-manage-not-allowed' }],
      });
    });
  });
});

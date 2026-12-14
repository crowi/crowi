import {
  binding,
  captureQueries,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  newId,
  publishPolicy,
  readPreferenceMode,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { canonicalizeBindings, type LowercaseObjectIdHex, type PrincipalKey, type ValidatedPageAccessBindings } from './page-access-canonical';
import {
  readCurrentPolicyGrants,
  readCurrentPolicyGrantsForHeads,
  readSnapshotGrants,
  SnapshotIntegrityError,
  upsertSnapshotGrants,
} from './page-access-grant';
import type { PolicySnapshotHead } from './page-access-policy';
import { claimSnapshotManifest } from './page-access-snapshot-manifest';
import { createRole } from './role';

const grants = () => collectionOf('pageaccessgrants');
const manifests = () => collectionOf('pageaccesssnapshotmanifests');

const makeRole = async (): Promise<ReturnType<typeof newId>> => {
  const created = await createRole(crowi, { displayName: `grant-role-${hexOf(newId())}` });
  if (created.kind !== 'created') throw new Error('role');
  return created.role._id;
};

/** A healthy published policy with a role, a user override and everyone, ready to be corrupted. */
const healthy = async (): Promise<PolicySnapshotHead> => {
  const [manager, roleId] = [await makeUser(crowi), await makeRole()];
  const everyone = await collectionOf('roles').findOne({ normalizedName: 'everyone' });
  return publishPolicy(crowi, [binding('user', manager._id, 'manage'), binding('role', roleId, 'edit'), binding('role', everyone?._id as never, 'read')]);
};

const expectIntegrity = async (head: PolicySnapshotHead, code: string) => {
  const error = await readCurrentPolicyGrants(crowi, head).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SnapshotIntegrityError);
  expect((error as SnapshotIntegrityError).code).toBe(code);
  // Redacted: nothing about the policy, its principals or its rows reaches the message.
  expect((error as Error).message).not.toMatch(/[0-9a-f]{24}/);
  expect(JSON.stringify(error)).not.toMatch(/[0-9a-f]{24}/);
};

describe('PageAccessGrant', () => {
  afterEach(async () => {
    await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
  });

  it('resumes only the matching opaque manifest claim and rejects a different owner or digest before grant writes', async () => {
    const roleA = { principalType: 'role' as const, principalId: hexOf(newId()) as LowercaseObjectIdHex, level: 'read' as const };
    const roleB = { principalType: 'role' as const, principalId: hexOf(newId()) as LowercaseObjectIdHex, level: 'manage' as const };
    const bindings = Object.freeze([roleA]) as unknown as ValidatedPageAccessBindings;
    const different = Object.freeze([roleB]) as unknown as ValidatedPageAccessBindings;
    const canonical = canonicalizeBindings(bindings);
    const input = {
      policyId: newId(),
      policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
      ownerOperationId: newId(),
      expectedHeadRevision: null,
      digest: canonical.digest,
      principalKeys: canonical.principalKeys,
      bindingCount: 1,
    };
    const claim = await claimSnapshotManifest(crowi, input);
    if (claim.kind !== 'claimed') throw new Error('claim');

    // A caller holding the rightful claim still cannot write bindings that do not match it.
    await expect(upsertSnapshotGrants(crowi, { claim: claim.claim, bindings: different })).rejects.toThrow(/claimed snapshot/);
    expect(await grants().countDocuments({ policyId: input.policyId })).toBe(0);
    // Another owner or digest never receives a claim in the first place.
    expect((await claimSnapshotManifest(crowi, { ...input, ownerOperationId: newId() })).kind).toBe('conflict');
    expect((await claimSnapshotManifest(crowi, { ...input, digest: canonicalizeBindings(different).digest })).kind).toBe('conflict');
    // A hand-built claim is refused before any write.
    await expect(upsertSnapshotGrants(crowi, { claim: { ...input, state: 'writing' } as never, bindings })).rejects.toThrow(/claim/);
    expect(await grants().countDocuments({ policyId: input.policyId })).toBe(0);

    expect(await upsertSnapshotGrants(crowi, { claim: claim.claim, bindings })).toEqual({ written: 1 });
    // Replay converges: the row already exists.
    expect(await upsertSnapshotGrants(crowi, { claim: claim.claim, bindings })).toEqual({ written: 0 });
    expect(await grants().countDocuments({ policyId: input.policyId })).toBe(1);
    expect(await readSnapshotGrants(crowi, { policyId: input.policyId, policyRevision: input.policyRevision })).toEqual([roleA]);
  });

  it('returns the same frozen canonical binding order on repeated current grant reads', async () => {
    const head = await healthy();
    const first = await readCurrentPolicyGrants(crowi, head);
    const second = await readCurrentPolicyGrants(crowi, head);
    expect(second).toEqual(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first[0])).toBe(true);
    const keys = first.map((b) => (b.principalType === 'linkClaimant' ? 'linkClaimant' : `${b.principalType}:${b.principalId}`));
    expect(keys).toEqual([...keys].sort());
    expect(first.map((b) => b.principalType).sort()).toEqual(['role', 'role', 'user']);
    expect(head.headPrincipals).toEqual(keys as PrincipalKey[]);
  });

  it('pins both current grant and captured-head manifest queries to primary', async () => {
    const head = await healthy();
    const recorded = captureQueries();
    await readCurrentPolicyGrants(crowi, head);
    recorded.restore();
    expect(recorded.records.map((r) => r.model).sort()).toEqual(['PageAccessGrant', 'PageAccessSnapshotManifest']);
    for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
    // The queries are bound to the captured head tuple, not to the policy alone.
    const manifestQuery = recorded.records.find((r) => r.model === 'PageAccessSnapshotManifest');
    expect(manifestQuery?.filter).toEqual({ policyId: head._id, policyRevision: head.headRevision });
  });

  it('throws a redacted snapshot integrity error instead of an empty array for incomplete state head principals count digest and row corruption', async () => {
    // Null head revision.
    let head = await healthy();
    await expectIntegrity({ ...head, headRevision: null }, 'null-head');

    // Manifest missing.
    head = await healthy();
    await manifests().deleteOne({ policyId: head._id });
    await expectIntegrity(head, 'manifest-missing');

    // Manifest not complete.
    head = await healthy();
    await manifests().updateOne({ policyId: head._id }, { $set: { state: 'writing' } });
    await expectIntegrity(head, 'manifest-incomplete');

    // Head principals differ from the manifest's summary.
    head = await healthy();
    await expectIntegrity({ ...head, headPrincipals: [...head.headPrincipals].reverse().slice(1) }, 'principal-mismatch');

    // A grant row is missing (count) or added (count).
    head = await healthy();
    await grants().deleteOne({ policyId: head._id, principalType: 'user' });
    await expectIntegrity(head, 'count-mismatch');

    // Same count, different level (digest).
    head = await healthy();
    await grants().updateOne({ policyId: head._id, principalType: 'user' }, { $set: { level: 'read' } });
    await expectIntegrity(head, 'digest-mismatch');

    // A malformed row.
    head = await healthy();
    await grants().updateOne({ policyId: head._id, principalType: 'user' }, { $set: { level: 'superuser' } });
    await expectIntegrity(head, 'malformed-row');

    // A row for a lookalike principal type.
    head = await healthy();
    await grants().updateOne({ policyId: head._id, principalType: 'user' }, { $set: { principalId: 'NOT-HEX' } });
    await expectIntegrity(head, 'malformed-row');
  });

  it('gives every head of a batch read the outcome its own read gives, in two primary queries, unaffected by its neighbours', async () => {
    const heads: [string, PolicySnapshotHead][] = [];
    const add = async (label: string, corrupt: (head: PolicySnapshotHead) => Promise<PolicySnapshotHead | void>) => {
      const head = await healthy();
      heads.push([label, (await corrupt(head)) ?? head]);
    };
    await add('healthy', async () => {});
    await add('null-head', async (head) => ({ ...head, headRevision: null }));
    await add('manifest-missing', async (head) => void (await manifests().deleteOne({ policyId: head._id })));
    await add('manifest-incomplete', async (head) => void (await manifests().updateOne({ policyId: head._id }, { $set: { state: 'writing' } })));
    await add('principal-mismatch', async (head) => ({ ...head, headPrincipals: [...head.headPrincipals].reverse().slice(1) }));
    await add('count-mismatch', async (head) => void (await grants().deleteOne({ policyId: head._id, principalType: 'user' })));
    await add('digest-mismatch', async (head) => void (await grants().updateOne({ policyId: head._id, principalType: 'user' }, { $set: { level: 'read' } })));
    await add(
      'malformed-row',
      async (head) => void (await grants().updateOne({ policyId: head._id, principalType: 'user' }, { $set: { level: 'superuser' } })),
    );
    const duplicateId = newId();
    await add('duplicate-row', async (head) => {
      // The unique index forbids it, so the repeated principal is written past the index the way a bypass would.
      const row = await grants().findOne({ policyId: head._id, principalType: 'user' });
      await grants().dropIndexes();
      await grants().insertOne({ ...row, _id: duplicateId } as never);
    });
    // Rows of another revision of a healthy policy must not reach the current one.
    await add('other-revision', async (head) => {
      const rows = await grants().find({ policyId: head._id }).toArray();
      await grants().insertMany(rows.map((row) => ({ ...row, _id: newId(), policyRevision: hexOf(newId()) })) as never);
    });

    const single = async (head: PolicySnapshotHead) => {
      try {
        return { kind: 'ok', bindings: await readCurrentPolicyGrants(crowi, head) };
      } catch (err) {
        if (!(err instanceof SnapshotIntegrityError)) throw err;
        return { kind: 'invalid', code: err.code };
      }
    };
    const expected = await Promise.all(heads.map(async ([label, head]) => ({ label, ...(await single(head)) })));
    expect(expected.map((e) => [e.label, e.kind === 'ok' ? 'ok' : (e as { code: string }).code])).toEqual([
      ['healthy', 'ok'],
      ['null-head', 'null-head'],
      ['manifest-missing', 'manifest-missing'],
      ['manifest-incomplete', 'manifest-incomplete'],
      ['principal-mismatch', 'principal-mismatch'],
      ['count-mismatch', 'count-mismatch'],
      ['digest-mismatch', 'digest-mismatch'],
      ['malformed-row', 'malformed-row'],
      ['duplicate-row', 'malformed-row'],
      ['other-revision', 'ok'],
    ]);

    const recorded = captureQueries();
    const outcomes = await readCurrentPolicyGrantsForHeads(
      crowi,
      heads.map(([, head]) => head),
    );
    recorded.restore();
    expect(
      outcomes.map((o, i) => ({ label: heads[i][0], ...(o.kind === 'ok' ? { kind: 'ok', bindings: o.bindings } : { kind: 'invalid', code: o.error.code }) })),
    ).toEqual(expected);
    for (const o of outcomes) if (o.kind === 'ok') expect(Object.isFrozen(o.bindings) && o.bindings.every(Object.isFrozen)).toBe(true);
    expect(recorded.records.map((r) => r.model).sort()).toEqual(['PageAccessGrant', 'PageAccessSnapshotManifest']);
    for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
    await grants().deleteOne({ _id: duplicateId });

    // The same head repeated past one query chunk still reads its rows once.
    const [, healthyHead] = heads[0];
    const repeated = await readCurrentPolicyGrantsForHeads(
      crowi,
      Array.from({ length: 513 }, () => healthyHead),
    );
    expect(new Set(repeated.map((o) => (o.kind === 'ok' ? JSON.stringify(o.bindings) : o.error.code)))).toEqual(
      new Set([JSON.stringify(expected[0].bindings)]),
    );
    await grants().createIndex({ policyId: 1, policyRevision: 1, principalType: 1, principalId: 1 }, { unique: true });
  });
});

import { Types } from 'mongoose';
import { clearCollections, collectionOf, hexOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { crowi } from 'src/test/setup';
import { createAdminAuthorizationDispatcher, runRoleWrite } from './admin-operations';
import { decodeAuthorizationSweepCursor, encodeAuthorizationSweepCursor, runAdminAuthorizationSweep } from './admin-sweep';
import { type AuthorizationSweepCursorV1, AuthorizationSweepCursorError, AUTHORIZATION_OPERATION_KINDS } from './authorization-operations';

const operations = () => collectionOf('authorizationoperations');

describe('admin sweep', () => {
  afterEach(async () => {
    await clearCollections('authorizationoperations', 'authorizationauditevents');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  });

  it('D-7 の cursor round-trip、operations ISO / hex 型維持、markers / revisions ObjectId 復元、未知version拒否', () => {
    const [operationId, pageId, revisionId] = [newId(), newId(), newId()];
    const until = new Date('2026-09-30T00:00:00.000Z').toISOString();
    const cursor: AuthorizationSweepCursorV1 = {
      version: 1,
      operations: { done: false, after: { until, id: hexOf(newId()) } },
      markers: { done: false, after: { operationId, pageId } },
      revisions: { done: false, after: { pageId, revisionId } },
    };
    const wire = encodeAuthorizationSweepCursor(cursor);
    // On the wire every id is lowercase hex and the operations stage keeps its ISO time and hex id.
    expect(wire).toEqual({
      version: 1,
      operations: { done: false, after: { until, id: cursor.operations.done ? '' : (cursor.operations.after?.id as string) } },
      markers: { done: false, after: { operationId: hexOf(operationId), pageId: hexOf(pageId) } },
      revisions: { done: false, after: { pageId: hexOf(pageId), revisionId: hexOf(revisionId) } },
    });
    const restored = decodeAuthorizationSweepCursor(JSON.parse(JSON.stringify(wire)));
    // Markers and revisions come back as ObjectIds; the operations stage stays strings.
    if (
      restored.markers.done ||
      !restored.markers.after ||
      restored.revisions.done ||
      !restored.revisions.after ||
      restored.operations.done ||
      !restored.operations.after
    ) {
      throw new Error('expected open stages');
    }
    expect(restored.markers.after.operationId).toBeInstanceOf(Types.ObjectId);
    expect(restored.markers.after.operationId.equals(operationId)).toBe(true);
    expect(restored.revisions.after.revisionId.equals(revisionId)).toBe(true);
    expect(typeof restored.operations.after.until).toBe('string');
    expect(typeof restored.operations.after.id).toBe('string');
    expect(encodeAuthorizationSweepCursor(restored)).toEqual(wire);
    // Done stages and null positions pass through.
    const fresh = { version: 1, operations: { done: true }, markers: { done: false, after: null }, revisions: { done: true } };
    expect(encodeAuthorizationSweepCursor(decodeAuthorizationSweepCursor(fresh))).toEqual(fresh);

    // Unknown versions and malformed stages are refused before anything runs.
    for (const bad of [
      { ...wire, version: 2 },
      { ...wire, extra: true },
      { ...wire, markers: { done: false, after: { operationId: 'ABC', pageId: hexOf(pageId) } } },
      { ...wire, markers: { done: false, after: { operationId: hexOf(operationId) } } },
      { ...wire, operations: { done: false, after: { until: '2026-09-30', id: hexOf(newId()) } } },
      { ...wire, revisions: { done: 'yes' } },
      null,
      'cursor',
    ]) {
      expect(() => decodeAuthorizationSweepCursor(bad)).toThrow(AuthorizationSweepCursorError);
    }
  });

  it('D-7 の4 kind の登録と残り default、recovery-required skip、既存 counts / issues / nextCursor', async () => {
    const dispatcher = createAdminAuthorizationDispatcher(crowi);
    const registered = AUTHORIZATION_OPERATION_KINDS.filter((kind) => dispatcher.isRegistered(kind));
    // The four admin kinds, plus the visibility / link-claim resumers the HTTP re-entry and the sweep share.
    expect(registered.sort()).toEqual(['claim-change', 'membership-change', 'page-transition', 'policy-edit', 'role-delete', 'role-write']);
    // The other kind keeps the default placeholder: nothing is stubbed to succeed.
    expect(dispatcher.isRegistered('recovery-repair')).toBe(false);

    const admin = await makeUser(crowi);
    // A role-write left pending (no invalidation port) that the sweep can resume but not finish without the port.
    const outcome = await runRoleWrite(
      crowi,
      { dispatcher, actorId: admin._id, idempotencyKey: `sweep-${hexOf(newId())}` },
      { action: 'create', values: { displayName: 'Swept' } },
    );
    expect(outcome.kind).toBe('pending');
    const pendingId = new Types.ObjectId((outcome as { operationId: string }).operationId);
    // A flagged operation and a kind without a real resumer are reported, never run.
    const flagged = newId();
    const transition = newId();
    const expired = { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' };
    const base = {
      actorKey: 'a',
      command: 'c',
      requestFingerprint: 'f'.repeat(64),
      intent: {},
      result: null,
      finishedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await operations().insertMany([
      {
        ...base,
        _id: flagged,
        kind: 'role-write',
        idempotencyKey: 'f',
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'corrupt-evidence' },
        lease: expired,
      },
      { ...base, _id: transition, kind: 'recovery-repair', idempotencyKey: 't', state: 'pending', progress: {}, lease: expired },
    ]);
    await expireLease(operations(), pendingId);

    const report = await runAdminAuthorizationSweep(crowi, dispatcher, { batchSize: 10 });
    expect(report.counts).toMatchObject({ resumed: 1, completed: 0, publishedRevisions: 0 });
    expect(report.issues).toEqual(
      expect.arrayContaining([
        { code: 'port-not-registered', operationId: hexOf(pendingId) },
        { code: 'resumer-not-registered', operationId: hexOf(transition) },
      ]),
    );
    expect(report.issues.some((issue) => 'operationId' in issue && issue.operationId === hexOf(flagged))).toBe(false);
    expect(await operations().findOne({ _id: flagged })).toMatchObject({ state: 'pending', lease: { token: 't' } });
    expect(report.nextCursor).toBeNull();
    // The sweep made no operation of its own.
    expect(await operations().countDocuments({})).toBe(3);

    // Out-of-range batch sizes are refused.
    await expect(runAdminAuthorizationSweep(crowi, dispatcher, { batchSize: 101 })).rejects.toBeInstanceOf(AuthorizationSweepCursorError);
  });
});

import { AuthorizationAuditEventSchema } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import { captureQueries, collectionOf, expectRedactedOperationalError, newDriverFailure, newId, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as auditModule from './authorization-audit-event';
import {
  appendAuthorizationAuditEvent,
  type AuthorizationAuditCursor,
  decodeAuthorizationAuditCursor,
  encodeAuthorizationAuditCursor,
  ensureAuthorizationAuditEventIndexes,
  readAuthorizationAuditEvents,
} from './authorization-audit-event';
import { AuthorizationIndexError, AuthorizationModelValidationError } from './authorization-model-support';

const audits = () => collectionOf('authorizationauditevents');

const entry = (over: Partial<Parameters<typeof appendAuthorizationAuditEvent>[1]> = {}) => ({
  operationId: newId().toHexString(),
  at: new Date('2026-09-01T00:00:00.000Z'),
  actorId: newId(),
  kind: 'role.update' as const,
  target: { roleId: newId() },
  outcome: 'succeeded' as const,
  ...over,
});

describe('AuthorizationAuditEvent', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await audits().deleteMany({});
  });

  it('D-2 の append 冪等、関数 facade 以外の公開入口なし、private collection、index verify、同 at の複合順序・role filter・limit+1・同時 append の境界前後・末尾後 append・cursor round-trip / 不正 / filter mismatch', async () => {
    // Only the facade, the index bootstrap and the cursor codec leave the module; the Model is not registered.
    expect(Object.keys(auditModule).sort()).toEqual([
      'appendAuthorizationAuditEvent',
      'decodeAuthorizationAuditCursor',
      'encodeAuthorizationAuditCursor',
      'ensureAuthorizationAuditEventIndexes',
      'readAuthorizationAuditEventByOperationId',
      'readAuthorizationAuditEvents',
    ]);
    expect(Object.keys(crowi.models)).not.toContain('AuthorizationAuditEvent');
    const indexes = await audits().listIndexes().toArray();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ operationId: 1 }))?.unique).toBe(true);
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ at: -1, _id: -1 }))).toBeDefined();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ 'target.roleId': 1, at: -1, _id: -1 }))).toBeDefined();
    await expect(ensureAuthorizationAuditEventIndexes(crowi)).resolves.toBeUndefined();

    // One row per operation: a second append for the same operation writes nothing, whatever it carries.
    const first = entry();
    expect(await appendAuthorizationAuditEvent(crowi, first)).toBe('appended');
    expect(await appendAuthorizationAuditEvent(crowi, { ...first, at: new Date(), kind: 'role.create' })).toBe('existing');
    expect(await audits().countDocuments({ operationId: first.operationId })).toBe(1);
    expect(await audits().findOne({ operationId: first.operationId })).toMatchObject({ kind: 'role.update', at: first.at });
    // Free text never gets in: the detail is a closed short code, and unknown target keys are refused.
    await expect(appendAuthorizationAuditEvent(crowi, entry({ detail: 'Anything goes here' }))).rejects.toBeInstanceOf(AuthorizationModelValidationError);
    await expect(appendAuthorizationAuditEvent(crowi, entry({ target: { note: 'x' } as never }))).rejects.toBeInstanceOf(AuthorizationModelValidationError);
    await audits().deleteMany({});

    // Rows sharing one `at` are ordered by `_id`, newest first; a page stops strictly before its cursor.
    const roleId = newId();
    const sameAt = new Date('2026-09-02T00:00:00.000Z');
    const ids: Types.ObjectId[] = [];
    for (let i = 0; i < 5; i++) {
      const _id = newId();
      ids.push(_id);
      await audits().insertOne({
        _id,
        at: sameAt,
        actorId: newId(),
        kind: 'role.update',
        target: { roleId },
        operationId: newId().toHexString(),
        outcome: 'succeeded',
        detail: null,
      });
    }
    await audits().insertOne({
      at: sameAt,
      actorId: newId(),
      kind: 'role.update',
      target: { roleId: newId() },
      operationId: newId().toHexString(),
      outcome: 'succeeded',
      detail: null,
    });

    const recorded = captureQueries();
    const page1 = await readAuthorizationAuditEvents(crowi, { roleId, limit: 2 });
    recorded.restore();
    for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
    // limit + 1 is read, limit returned.
    expect(recorded.records.find((r) => r.model === 'AuthorizationAuditEvent')?.options.limit).toBe(3);
    const newestFirst = [...ids].reverse().map((id) => id.toHexString());
    expect(page1.items.map((e) => e.id.toHexString())).toEqual(newestFirst.slice(0, 2));
    // The entries are plain frozen values with nothing that can write.
    expect(Object.isFrozen(page1.items[0])).toBe(true);
    expect(typeof (page1.items[0] as unknown as { save?: unknown }).save).toBe('undefined');

    // A row appended after page one with a newer time is not in later pages; an older late row is.
    await audits().insertOne({
      at: new Date('2026-09-03T00:00:00.000Z'),
      actorId: newId(),
      kind: 'role.update',
      target: { roleId },
      operationId: newId().toHexString(),
      outcome: 'succeeded',
      detail: null,
    });
    const lateOld = newId();
    await audits().insertOne({
      _id: lateOld,
      at: new Date('2026-08-01T00:00:00.000Z'),
      actorId: newId(),
      kind: 'role.update',
      target: { roleId },
      operationId: newId().toHexString(),
      outcome: 'succeeded',
      detail: null,
    });
    const wire = encodeAuthorizationAuditCursor(page1.next as AuthorizationAuditCursor);
    const decoded = decodeAuthorizationAuditCursor(wire, roleId.toHexString());
    expect(decoded).toEqual(page1.next);
    const page2 = await readAuthorizationAuditEvents(crowi, { roleId, after: decoded, limit: 2 });
    expect(page2.items.map((e) => e.id.toHexString())).toEqual(newestFirst.slice(2, 4));
    const page3 = await readAuthorizationAuditEvents(crowi, { roleId, after: page2.next as AuthorizationAuditCursor, limit: 2 });
    expect(page3.items.map((e) => e.id.toHexString())).toEqual([newestFirst[4], lateOld.toHexString()]);
    expect(page3.next).toBeNull();
    // Rows read earlier never come back on a later page.
    const seen = [...page1.items, ...page2.items, ...page3.items].map((e) => e.id.toHexString());
    expect(new Set(seen).size).toBe(seen.length);
    // An append after the end shows on a fresh read from the top.
    await appendAuthorizationAuditEvent(crowi, entry({ target: { roleId }, at: new Date('2026-09-04T00:00:00.000Z') }));
    expect((await readAuthorizationAuditEvents(crowi, { roleId, limit: 1 })).items[0].at.toISOString()).toBe('2026-09-04T00:00:00.000Z');

    // A cursor read under a Role filter does not fit another filter, and malformed cursors are refused.
    expect(() => decodeAuthorizationAuditCursor(wire, null)).toThrow(AuthorizationModelValidationError);
    expect(() => decodeAuthorizationAuditCursor(wire, newId().toHexString())).toThrow(AuthorizationModelValidationError);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    for (const bad of [
      '',
      'x'.repeat(513),
      'not base64!',
      encode({ v: 2, roleId: null, after: { at: sameAt.toISOString(), id: ids[0].toHexString() } }),
      encode({ v: 1, roleId: null, after: { at: '2026-09-02', id: ids[0].toHexString() } }),
      encode({ v: 1, roleId: null, after: { at: sameAt.toISOString(), id: ids[0].toHexString().toUpperCase() } }),
      encode({ v: 1, roleId: null, after: { at: sameAt.toISOString(), id: ids[0].toHexString() }, extra: 1 }),
    ]) {
      expect(() => decodeAuthorizationAuditCursor(bad, null)).toThrow(AuthorizationModelValidationError);
    }
    await expect(readAuthorizationAuditEvents(crowi, { limit: 201 })).rejects.toBeInstanceOf(AuthorizationModelValidationError);
  });

  it('stops boot on an index built with other options and redacts driver errors', async () => {
    const model = mongoose.model('AuthorizationAuditEvent');
    await model.collection.dropIndex('operationId_1');
    await model.collection.createIndex({ operationId: 1 }, { name: 'operationId_1' });
    const error = await ensureAuthorizationAuditEventIndexes(crowi).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthorizationIndexError);
    await model.collection.dropIndex('operationId_1');
    await expect(ensureAuthorizationAuditEventIndexes(crowi)).resolves.toBeUndefined();

    const injected = newDriverFailure();
    jest.spyOn(mongoose.Query.prototype, 'exec').mockRejectedValue(injected);
    expectRedactedOperationalError(await readAuthorizationAuditEvents(crowi).catch((e: unknown) => e), injected);
  });
});

describe('authorization audit event: page.import', () => {
  it('lists the kind and refuses a row for it from an actor or from a null actor', async () => {
    const entry = {
      operationId: new Types.ObjectId().toHexString(),
      at: new Date(),
      kind: 'page.import' as const,
      target: { pageId: new Types.ObjectId() },
      outcome: 'succeeded' as const,
    };
    await expect(appendAuthorizationAuditEvent(crowi, { ...entry, actorId: new Types.ObjectId() })).rejects.toThrow();
    await expect(appendAuthorizationAuditEvent(crowi, { ...entry, actorId: null, detail: 'system-import' })).rejects.toThrow();
    expect(AuthorizationAuditEventSchema.shape.kind.options).toContain('page.import');
    expect(await mongoose.connection.collection('authorizationauditevents').countDocuments({ operationId: entry.operationId })).toBe(0);
  });
});

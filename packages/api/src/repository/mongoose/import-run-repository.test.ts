import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import type {
  ImportClaim,
  ImportFinishProgress,
  ImportRunRecord,
  ImportRunRepository,
  ImportRunState,
  NewImportRunRecord,
} from 'src/repository/import-run-repository';
import { assertImportRunIndexes, createImportRunRepository, parseImportRunRecord } from 'src/repository/mongoose/import-run-repository';
import { crowi } from 'src/test/setup';

const digest = (char: string) => char.repeat(64);
const hex = () => new Types.ObjectId().toHexString();
const PLAN = digest('c');

let sources = 0;
const source = () => (++sources).toString(16).padStart(64, '0');

const newClaim = (): ImportClaim => ({ active: true, token: randomUUID(), host: 'host-1', pid: 100, processStartedAt: '2026-12-01T03:04:05.006Z' });

const newRecord = (overrides: Partial<NewImportRunRecord> = {}): NewImportRunRecord => ({
  runId: hex(),
  sourceIdentityDigest: source(),
  bundleDigest: digest('b'),
  planDigest: PLAN,
  summary: {
    prefix: '/imported',
    adapter: { name: 'markdown', version: '1.0' },
    totalSteps: 3,
    counts: { people: 1, roles: 0, memberships: 0, pages: 2, revisions: 2, files: 0 },
  },
  buildVersion: '2.6.0',
  state: 'unstarted',
  completedSteps: 0,
  claim: newClaim(),
  lastStop: null,
  ...overrides,
});

const model = () => crowi.model('ImportRun');
const repository = (): ImportRunRepository => createImportRunRepository(crowi);
const raw = (runId: string) => model().collection.findOne({ _id: new Types.ObjectId(runId) });

/** Inserts a claimed run and returns what the next call needs. */
const insertRun = async (overrides: Partial<NewImportRunRecord> = {}) => {
  const record = newRecord(overrides);
  await expect(repository().insert(record)).resolves.toBe('ok');
  if (!record.claim) throw new Error('unclaimed');
  return { record, runId: record.runId, token: record.claim.token };
};

/** A run with no claim, optionally moved on: the state a released run is left in. */
const releasedRun = async (state: ImportRunState = 'unstarted', completedSteps = 0) => {
  const { record, runId, token } = await insertRun();
  await repository().release(runId, token, 0, null);
  await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: { state, completedSteps } });
  return { record, runId };
};

type Writer = 'insertMany' | 'updateOne' | 'deleteOne';
type WriteFn = (...args: unknown[]) => unknown;

/** Makes the model's next write throw, either before it reaches the database or after it was applied. */
const failWrite = (method: Writer, when: 'before' | 'after') => {
  const target = model() as unknown as Record<Writer, WriteFn>;
  const original = target[method].bind(model());
  return jest.spyOn(target, method).mockImplementationOnce((...args) => {
    const fail = () => Promise.reject(new Error('driver exploded with secret-value'));
    const run = async () => {
      if (when === 'after') {
        const pending = original(...args) as { exec?: () => Promise<unknown> };
        await (pending.exec ? pending.exec() : pending);
      }
      return fail();
    };
    return method === 'insertMany' ? run() : { exec: run };
  });
};

const failRead = (method: 'find' | 'findOne') =>
  jest.spyOn(model() as unknown as Record<string, WriteFn>, method).mockImplementation(() => {
    throw new Error('driver exploded with secret-value');
  });

const expectCode = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught as Error & { code?: string; cause?: unknown },
  );
  expect(error).toMatchObject({ code, message: code });
  expect(error?.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain('secret-value');
};

beforeAll(async () => {
  await model().init();
});

beforeEach(async () => {
  await model().collection.deleteMany({});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ImportRun collection (AC-1)', () => {
  it('is importRuns with the source index and the single claim index', async () => {
    expect(model().collection.name).toBe('importRuns');
    const catalog = await model().collection.listIndexes().toArray();
    expect(catalog.find((index) => index.name === 'sourceIdentityDigest_1')).toMatchObject({ key: { sourceIdentityDigest: 1 }, unique: true });
    expect(catalog.find((index) => index.name === 'single_import_claim')).toMatchObject({
      key: { 'claim.active': 1 },
      unique: true,
      partialFilterExpression: { 'claim.active': true },
    });
  });

  it('lets the database refuse a second row for a source and a second claimed row', async () => {
    const first = await insertRun();
    const row = await raw(first.runId);
    await expect(model().collection.insertOne({ ...row, _id: new Types.ObjectId(), claim: null })).rejects.toMatchObject({ code: 11000 });
    await expect(model().collection.insertOne({ ...row, _id: new Types.ObjectId(), sourceIdentityDigest: source() })).rejects.toMatchObject({ code: 11000 });
  });

  it('refuses a field the schema does not declare', async () => {
    const { runId } = await insertRun();
    await expect(model().updateOne({ _id: runId }, { $set: { extra: 1 } } as never)).rejects.toThrow('strict');
    await expect(model().insertMany([{ extra: 1 }] as never)).rejects.toThrow('strict');
  });

  it('stores an empty prefix and adapter strings', async () => {
    const record = newRecord();
    const empty = { ...record, summary: { ...record.summary, prefix: '', adapter: { name: '', version: '' } } };
    await expect(repository().insert(empty)).resolves.toBe('ok');
    await expect(repository().read(empty.runId)).resolves.toMatchObject({ summary: empty.summary });
  });
});

describe('concurrent claims (AC-3)', () => {
  const settle = async (calls: Array<Promise<'ok' | 'mismatch'>>) => (await Promise.all(calls)).sort();

  it('gives one of two inserts of the same run, the same source or different sources', async () => {
    const same = newRecord();
    await expect(settle([repository().insert(same), repository().insert({ ...same, claim: newClaim() })])).resolves.toEqual(['mismatch', 'ok']);

    await model().collection.deleteMany({});
    const sourceIdentityDigest = source();
    await expect(settle([repository().insert(newRecord({ sourceIdentityDigest })), repository().insert(newRecord({ sourceIdentityDigest }))])).resolves.toEqual(
      ['mismatch', 'ok'],
    );

    await model().collection.deleteMany({});
    await expect(settle([repository().insert(newRecord()), repository().insert(newRecord())])).resolves.toEqual(['mismatch', 'ok']);
    await expect(repository().list()).resolves.toHaveLength(1);
  });

  it('gives one of two claims of one run, leaving the other claim out of the row', async () => {
    const { runId } = await releasedRun();
    const claims = [newClaim(), newClaim()];
    const results = await Promise.all(claims.map((claim) => repository().claim(runId, PLAN, 'unstarted', 0, claim)));
    expect([...results].sort()).toEqual(['mismatch', 'ok']);
    const winner = claims[results.indexOf('ok')];
    await expect(repository().read(runId)).resolves.toMatchObject({ claim: winner });
  });

  it('gives one of two claims of different sources and leaves the other row untouched', async () => {
    const first = await releasedRun();
    const second = await releasedRun();
    const before = [await raw(first.runId), await raw(second.runId)];
    const results = await Promise.all([first, second].map((run) => repository().claim(run.runId, PLAN, 'unstarted', 0, newClaim())));
    expect([...results].sort()).toEqual(['mismatch', 'ok']);
    const loser = results.indexOf('mismatch');
    expect(await raw([first, second][loser].runId)).toEqual(before[loser]);
  });
});

describe('claim-holding writes (AC-4)', () => {
  it('walks unstarted, writing, advance and finish', async () => {
    const { runId, token, record } = await insertRun();
    await expect(repository().assertClaim(runId, PLAN, token)).resolves.toMatchObject({ state: 'unstarted', completedSteps: 0, claim: record.claim });
    await expect(repository().markWriting(runId, token, 0)).resolves.toBe('ok');
    await expect(repository().advance(runId, token, 0, 3)).resolves.toBe('ok');
    await expect(repository().advance(runId, token, 1, 3)).resolves.toBe('ok');
    await expect(repository().finish(runId, token, 2, 3, 'writing')).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'written', completedSteps: 3, claim: null, lastStop: null });
    await expectCode(repository().assertClaim(runId, PLAN, token), 'claim-lost');
  });

  it('finishes a run with no writing step from unstarted, clearing the previous stop', async () => {
    const { runId, token } = await insertRun();
    await repository().release(runId, token, 0, { stepIndex: 1, code: 'some-stop' });
    const next = newClaim();
    await expect(repository().claim(runId, PLAN, 'unstarted', 0, next)).resolves.toBe('ok');
    await repository().advance(runId, next.token, 0, 3);
    await repository().advance(runId, next.token, 1, 3);
    await expect(repository().finish(runId, next.token, 2, 3, 'unstarted')).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'written', lastStop: null });
  });

  it('releases with a stop, with null and keeping the stop', async () => {
    const { runId, token } = await insertRun();
    await expect(repository().release(runId, token, 0, { stepIndex: null, code: 'interrupted' })).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ claim: null, lastStop: { stepIndex: null, code: 'interrupted' } });

    const second = newClaim();
    await repository().claim(runId, PLAN, 'unstarted', 0, second);
    await expect(repository().release(runId, second.token, 0, 'keep')).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ claim: null, lastStop: { code: 'interrupted' } });

    const third = newClaim();
    await repository().claim(runId, PLAN, 'unstarted', 0, third);
    await expect(repository().release(runId, third.token, 0, null)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ claim: null, lastStop: null });
  });

  it('changes nothing for a stale token, a wrong index or state, or an invalid argument', async () => {
    const { runId, token } = await insertRun();
    const before = await raw(runId);
    const other = randomUUID();
    const refused: Array<Promise<'ok' | 'mismatch'>> = [
      repository().markWriting(runId, other, 0),
      repository().markWriting(runId, token, 1),
      repository().markWriting(runId, token, -1),
      repository().markWriting(runId, token, 0.5),
      repository().markWriting(runId, token, Number.MAX_SAFE_INTEGER + 1),
      repository().markWriting('nope', token, 0),
      repository().markWriting(runId, 'nope', 0),
      repository().advance(runId, other, 0, 3),
      repository().advance(runId, token, 1, 3),
      repository().advance(runId, token, 0, 0),
      repository().advance(runId, token, 0, 1.5),
      repository().advance(runId, token, 0, Number.NaN),
      repository().advance(runId, token, 2, 3),
      repository().advance(runId, token, 3, 3),
      repository().advance(runId, token, 0, 9),
      repository().finish(runId, token, 0, 3, 'unstarted'),
      repository().finish(runId, token, 0, 1, 'unstarted'),
      repository().finish(runId, token, 2, 3, 'unstarted'),
      repository().release(runId, other, 0, null),
      repository().release(runId, token, 1, null),
      repository().release(runId, token, 0, { stepIndex: 3, code: 'out-of-range' }),
      repository().release(runId, token, 0, { stepIndex: -1, code: 'x' }),
      repository().release(runId, token, 0, { stepIndex: 0, code: 'Bad Code' }),
      repository().claim(runId, PLAN, 'unstarted', 0, { ...newClaim(), pid: 0 }),
      repository().claim(runId, PLAN, 'unstarted', 0, { ...newClaim(), host: 'h'.repeat(256) }),
      repository().claim(runId, PLAN, 'unstarted', 0, { ...newClaim(), processStartedAt: '2026-12-01' }),
    ];
    await expect(Promise.all(refused)).resolves.toEqual(refused.map(() => 'mismatch'));
    expect(await raw(runId)).toEqual(before);
  });

  it('finishes only from the expected state', async () => {
    const { runId, token } = await insertRun();
    await repository().advance(runId, token, 0, 3);
    await repository().advance(runId, token, 1, 3);
    await expect(repository().finish(runId, token, 2, 3, 'writing')).resolves.toBe('mismatch');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'unstarted', completedSteps: 2 });
  });

  it('claims only the plan, state and completed steps the row has', async () => {
    const { runId } = await releasedRun('writing', 1);
    await expect(repository().claim(runId, digest('d'), 'writing', 1, newClaim())).resolves.toBe('mismatch');
    await expect(repository().claim(runId, PLAN, 'unstarted', 1, newClaim())).resolves.toBe('mismatch');
    await expect(repository().claim(runId, PLAN, 'writing', 2, newClaim())).resolves.toBe('mismatch');
    await expect(repository().claim(runId, PLAN, 'writing', 1, newClaim())).resolves.toBe('ok');
  });

  it('refuses an insert that is not a fresh claimed record', async () => {
    const invalid = [
      newRecord({ claim: null }),
      newRecord({ state: 'writing' }),
      newRecord({ completedSteps: 1 }),
      newRecord({ lastStop: { stepIndex: null, code: 'x' } }),
      newRecord({ runId: 'ABC' }),
      newRecord({ planDigest: 'A'.repeat(64) }),
      newRecord({ buildVersion: '' }),
      newRecord({ buildVersion: 'é'.repeat(129) }),
      newRecord({ summary: { ...newRecord().summary, totalSteps: 0 } }),
    ];
    for (const record of invalid) await expect(repository().insert(record)).resolves.toBe('mismatch');
    await expect(repository().list()).resolves.toEqual([]);
  });
});

describe('recover and discard (AC-5)', () => {
  it('recovers only the claim, plan and step it names', async () => {
    const { runId, token } = await insertRun();
    const before = await raw(runId);
    await expect(repository().recover(runId, PLAN, randomUUID(), 0, null)).resolves.toBe('mismatch');
    await expect(repository().recover(runId, digest('d'), token, 0, null)).resolves.toBe('mismatch');
    await expect(repository().recover(runId, PLAN, token, 1, null)).resolves.toBe('mismatch');
    expect(await raw(runId)).toEqual(before);
    await expect(repository().recover(runId, PLAN, token, 0, { stepIndex: 0, code: 'process-ended' })).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ claim: null, lastStop: { stepIndex: 0, code: 'process-ended' } });
  });

  it('recovers the claim of a written run', async () => {
    const { runId } = await releasedRun('written', 3);
    const claim = newClaim();
    await expect(repository().claim(runId, PLAN, 'written', 3, claim)).resolves.toBe('ok');
    await expect(repository().recover(runId, PLAN, claim.token, 3, null)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'written', claim: null });
  });

  it('discards only an unstarted run and leaves the others', async () => {
    const kept = await releasedRun();
    const { runId, token } = await insertRun();
    await expect(repository().discard(runId, randomUUID(), 0)).resolves.toBe('mismatch');
    await expect(repository().discard(runId, token, 0)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toBeNull();
    await expect(repository().read(kept.runId)).resolves.not.toBeNull();
  });

  it.each([
    ['writing', 0],
    ['written', 3],
  ] as const)('does not touch a %s run on discard', async (state, completedSteps) => {
    const { runId } = await releasedRun(state, completedSteps);
    const claim = newClaim();
    await repository().claim(runId, PLAN, state, completedSteps, claim);
    const before = await raw(runId);
    await expect(repository().discard(runId, claim.token, completedSteps)).resolves.toBe('mismatch');
    expect(await raw(runId)).toEqual(before);
  });
});

describe('writes whose result is unknown (AC-6)', () => {
  const read = (runId: string) => repository().read(runId);

  it('insert', async () => {
    const before = newRecord();
    failWrite('insertMany', 'before');
    await expectCode(repository().insert(before), 'storage-error');
    await expect(read(before.runId)).resolves.toBeNull();

    failWrite('insertMany', 'after');
    await expect(repository().insert(before)).resolves.toBe('ok');

    // Another run holds the source: the duplicate key is read back and the row is not ours.
    await expect(repository().insert(newRecord({ sourceIdentityDigest: before.sourceIdentityDigest }))).resolves.toBe('mismatch');
  });

  it('claim', async () => {
    const { runId } = await releasedRun();
    const claim = newClaim();
    failWrite('updateOne', 'before');
    await expectCode(repository().claim(runId, PLAN, 'unstarted', 0, claim), 'storage-error');
    failWrite('updateOne', 'after');
    await expect(repository().claim(runId, PLAN, 'unstarted', 0, claim)).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().claim(runId, PLAN, 'unstarted', 0, newClaim())).resolves.toBe('mismatch');
    failWrite('updateOne', 'before');
    await expectCode(repository().claim(hex(), PLAN, 'unstarted', 0, newClaim()), 'storage-error');
  });

  it('markWriting and advance', async () => {
    const { runId, token } = await insertRun();
    failWrite('updateOne', 'before');
    await expectCode(repository().markWriting(runId, token, 0), 'storage-error');
    await expect(read(runId)).resolves.toMatchObject({ state: 'unstarted' });
    failWrite('updateOne', 'before');
    await expect(repository().markWriting(runId, randomUUID(), 0)).resolves.toBe('mismatch');
    failWrite('updateOne', 'after');
    await expect(repository().markWriting(runId, token, 0)).resolves.toBe('ok');

    failWrite('updateOne', 'before');
    await expectCode(repository().advance(runId, token, 0, 3), 'storage-error');
    await expect(read(runId)).resolves.toMatchObject({ completedSteps: 0 });
    failWrite('updateOne', 'after');
    await expect(repository().advance(runId, token, 0, 3)).resolves.toBe('ok');
    await expect(read(runId)).resolves.toMatchObject({ completedSteps: 1 });
    failWrite('updateOne', 'before');
    await expect(repository().advance(runId, randomUUID(), 1, 3)).resolves.toBe('mismatch');
  });

  it('finish', async () => {
    const { runId, token } = await insertRun();
    await repository().advance(runId, token, 0, 3);
    await repository().advance(runId, token, 1, 3);
    failWrite('updateOne', 'before');
    await expectCode(repository().finish(runId, token, 2, 3, 'unstarted'), 'storage-error');
    failWrite('updateOne', 'before');
    await expect(repository().finish(runId, randomUUID(), 2, 3, 'unstarted')).resolves.toBe('mismatch');
    failWrite('updateOne', 'after');
    await expect(repository().finish(runId, token, 2, 3, 'unstarted')).resolves.toBe('ok');
    await expect(read(runId)).resolves.toMatchObject({ state: 'written', claim: null });

    // Released without being written: there is no claim left and nothing was finished.
    const released = await releasedRun('unstarted', 2);
    failWrite('updateOne', 'before');
    await expect(repository().finish(released.runId, randomUUID(), 2, 3, 'unstarted')).resolves.toBe('mismatch');
  });

  it('release', async () => {
    const { runId, token } = await insertRun();
    const stop = { stepIndex: 0, code: 'interrupted' };
    failWrite('updateOne', 'before');
    await expectCode(repository().release(runId, token, 0, stop), 'storage-error');
    await expect(read(runId)).resolves.toMatchObject({ claim: { token } });
    failWrite('updateOne', 'after');
    await expect(repository().release(runId, token, 0, stop)).resolves.toBe('ok');
    // The claim is gone: the same stop reads as done, another one does not.
    failWrite('updateOne', 'before');
    await expect(repository().release(runId, token, 0, stop)).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().release(runId, token, 0, null)).resolves.toBe('mismatch');
    failWrite('updateOne', 'before');
    await expect(repository().release(runId, token, 0, 'keep')).resolves.toBe('ok');
  });

  it('recover', async () => {
    const { runId, token } = await insertRun();
    failWrite('updateOne', 'before');
    await expectCode(repository().recover(runId, PLAN, token, 0, null), 'storage-error');
    failWrite('updateOne', 'before');
    await expect(repository().recover(runId, PLAN, randomUUID(), 0, null)).resolves.toBe('mismatch');
    failWrite('updateOne', 'after');
    await expect(repository().recover(runId, PLAN, token, 0, null)).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().recover(runId, PLAN, token, 0, { stepIndex: null, code: 'other' })).resolves.toBe('mismatch');
  });

  it('discard', async () => {
    const { runId, token } = await insertRun();
    failWrite('deleteOne', 'before');
    await expectCode(repository().discard(runId, token, 0), 'storage-error');
    failWrite('deleteOne', 'before');
    await expect(repository().discard(runId, randomUUID(), 0)).resolves.toBe('mismatch');
    failWrite('deleteOne', 'after');
    await expect(repository().discard(runId, token, 0)).resolves.toBe('ok');
    await expect(read(runId)).resolves.toBeNull();

    const released = await releasedRun();
    failWrite('deleteOne', 'before');
    await expect(repository().discard(released.runId, randomUUID(), 0)).resolves.toBe('mismatch');
  });

  it('is a storage error when the read back fails too', async () => {
    const { runId, token } = await insertRun();
    failWrite('updateOne', 'after');
    failRead('findOne');
    await expectCode(repository().markWriting(runId, token, 0), 'storage-error');
  });

  it('recovers the claim of an abandoned run from another repository and claims it again', async () => {
    const { runId } = await insertRun();
    const successor = repository();
    const [left] = await successor.list();
    const oldToken = left.claim?.token ?? '';
    await expect(successor.claim(runId, PLAN, 'unstarted', 0, newClaim())).resolves.toBe('mismatch');
    await expect(successor.recover(runId, PLAN, oldToken, left.completedSteps, null)).resolves.toBe('ok');
    await expect(successor.claim(runId, PLAN, 'unstarted', 0, newClaim())).resolves.toBe('ok');
  });
});

describe('reads (AC-7)', () => {
  it('lists by run id, finds by source and by claim, and returns null or empty when there is none', async () => {
    await expect(repository().list()).resolves.toEqual([]);
    await expect(repository().read(hex())).resolves.toBeNull();
    await expect(repository().readBySource(source())).resolves.toBeNull();
    await expect(repository().readClaimed()).resolves.toBeNull();

    const high = 'f'.repeat(24);
    const low = '0'.repeat(23) + '1';
    const first = await insertRun({ runId: high });
    await repository().release(high, first.token, 0, null);
    const second = await insertRun({ runId: low });
    expect((await repository().list()).map((row) => row.runId)).toEqual([low, high]);
    await expect(repository().readBySource(first.record.sourceIdentityDigest)).resolves.toMatchObject({ runId: high });
    const claimed: ImportRunRecord | null = await repository().readClaimed();
    expect(claimed).toMatchObject({ ...second.record, createdAt: expect.any(String), updatedAt: expect.any(String) });
  });

  it('refuses invalid read arguments', async () => {
    await expectCode(repository().read('x'), 'run-invalid');
    await expectCode(repository().readBySource('x'), 'run-invalid');
    await expectCode(repository().assertClaim('x', PLAN, randomUUID()), 'run-invalid');
    await expectCode(repository().assertClaim(hex(), 'x', randomUUID()), 'run-invalid');
    await expectCode(repository().assertClaim(hex(), PLAN, 'x'), 'claim-lost');
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing field', { $unset: { planDigest: '' } }],
    ['a missing claim', { $unset: { claim: '' } }],
    ['a missing count', { $unset: { 'summary.counts.files': '' } }],
    ['a wrong type', { $set: { completedSteps: '0' } }],
    ['an unknown state', { $set: { state: 'done' } }],
    ['completed steps at the total without written', { $set: { completedSteps: 3 } }],
    ['written short of the total', { $set: { state: 'written' } }],
    ['a bad stop code', { $set: { lastStop: { stepIndex: null, code: 'Bad Code' } } }],
    ['a stop past the last step', { $set: { lastStop: { stepIndex: 3, code: 'x' } } }],
    ['a claim date that is a string', { $set: { 'claim.processStartedAt': 'secret-value' } }],
  ])('rejects a row with %s', async (_name, change) => {
    const { runId, token } = await insertRun();
    await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, change);
    await expectCode(repository().read(runId), 'run-invalid');
    await expectCode(repository().list(), 'run-invalid');
    if (!('$unset' in change)) await expectCode(repository().assertClaim(runId, PLAN, token), 'run-invalid');
  });

  it('rejects a value that is not a row', () => {
    expect(() => parseImportRunRecord(undefined)).toThrow('run-invalid');
    expect(() => parseImportRunRecord({})).toThrow('run-invalid');
  });

  it('turns a failing read into storage-error without the driver text', async () => {
    failRead('find');
    failRead('findOne');
    await expectCode(repository().list(), 'storage-error');
    await expectCode(repository().read(hex()), 'storage-error');
    await expectCode(repository().readBySource(source()), 'storage-error');
    await expectCode(repository().readClaimed(), 'storage-error');
    await expectCode(repository().assertClaim(hex(), PLAN, randomUUID()), 'storage-error');
  });
});

describe('assertImportRunIndexes (AC-8)', () => {
  afterEach(async () => {
    await model().collection.dropIndexes();
    await model().createIndexes();
  });

  const indexNames = async () => (await model().collection.listIndexes().toArray()).map((index) => index.name).sort();

  it('passes with the schema indexes', async () => {
    await expect(assertImportRunIndexes(crowi)).resolves.toBeUndefined();
  });

  it.each(['sourceIdentityDigest_1', 'single_import_claim'])('refuses a missing %s and creates nothing', async (name) => {
    await model().collection.dropIndex(name);
    const before = await indexNames();
    await expectCode(assertImportRunIndexes(crowi), 'index-missing');
    expect(await indexNames()).toEqual(before);
  });

  it('refuses the same key without unique, and a claim index without the partial filter', async () => {
    await model().collection.dropIndex('sourceIdentityDigest_1');
    await model().collection.createIndex({ sourceIdentityDigest: 1 });
    await expectCode(assertImportRunIndexes(crowi), 'index-missing');

    await model().collection.dropIndexes();
    await model().createIndexes();
    await model().collection.dropIndex('single_import_claim');
    await model().collection.createIndex({ 'claim.active': 1 }, { unique: true });
    await expectCode(assertImportRunIndexes(crowi), 'index-missing');
  });

  it('is a storage error when the index list cannot be read', async () => {
    jest.spyOn(model().collection, 'listIndexes').mockImplementation(() => {
      throw new Error('driver exploded with secret-value');
    });
    await expectCode(assertImportRunIndexes(crowi), 'storage-error');
  });
});

describe('finishing a written run', () => {
  const pending: ImportFinishProgress = { backlink: 'pending', search: 'pending', finalCheck: 'pending' };
  const linked: ImportFinishProgress = { ...pending, backlink: 'done' };
  const ready: ImportFinishProgress = { backlink: 'done', search: 'rebuilt', finalCheck: 'pending' };
  const done: ImportFinishProgress = { ...ready, finalCheck: 'done' };

  /** A written run a finisher holds, with the progress it has recorded so far. */
  const written = async (progress?: ImportFinishProgress) => {
    const { runId } = await releasedRun('written', 3);
    if (progress) await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: { finishProgress: progress } });
    const claim = newClaim();
    await expect(repository().claim(runId, PLAN, 'written', 3, claim)).resolves.toBe('ok');
    return { runId, token: claim.token };
  };

  it('reads a row without progress as before, and the consistent rows of a finishing run', async () => {
    const { runId } = await releasedRun('written', 3);
    expect(await repository().read(runId)).not.toHaveProperty('finishProgress');
    expect(await raw(runId)).not.toHaveProperty('finishProgress');

    const set = (change: Record<string, unknown>) => model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: change });
    await set({ finishProgress: ready, lastStop: { stepIndex: null, code: 'x', stage: 'final-check' } });
    await expect(repository().read(runId)).resolves.toMatchObject({ finishProgress: ready, lastStop: { stage: 'final-check' } });
    await set({ state: 'complete', finishProgress: done, lastStop: null });
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'complete', finishProgress: done, completedSteps: 3 });
  });

  it.each<[string, Record<string, unknown>]>([
    ['complete short of the total', { state: 'complete', completedSteps: 2, finishProgress: done }],
    ['complete without progress', { state: 'complete' }],
    ['complete with a pending backlink', { state: 'complete', finishProgress: { ...done, backlink: 'pending' } }],
    ['complete with a pending search', { state: 'complete', finishProgress: { ...done, search: 'pending' } }],
    ['complete with a pending final check', { state: 'complete', finishProgress: ready }],
    ['written with a done final check', { state: 'written', finishProgress: done }],
    ['writing with progress', { state: 'writing', completedSteps: 1, finishProgress: pending }],
    ['null progress', { finishProgress: null }],
    ['unknown progress', { finishProgress: { ...pending, search: 'maybe' } }],
    ['progress with another key', { finishProgress: { ...pending, extra: 'x' } }],
    ['a stage on a complete run', { state: 'complete', finishProgress: done, lastStop: { stepIndex: null, code: 'x', stage: 'search' } }],
    ['a stage on a run still writing', { state: 'writing', completedSteps: 1, lastStop: { stepIndex: null, code: 'x', stage: 'search' } }],
    ['a stage on a step', { lastStop: { stepIndex: 0, code: 'x', stage: 'search' } }],
    ['an unknown stage', { lastStop: { stepIndex: null, code: 'x', stage: 'other' } }],
  ])('rejects a row that is %s', async (_name, change) => {
    const { runId } = await releasedRun('written', 3);
    await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: change });
    await expectCode(repository().read(runId), 'run-invalid');
  });

  it('records a stop of a stage on a written run only', async () => {
    const stop = { stepIndex: null, code: 'search-failed', stage: 'search' } as const;
    const early = await insertRun();
    const before = await raw(early.runId);
    await expect(repository().release(early.runId, early.token, 0, stop)).resolves.toBe('mismatch');
    await expect(repository().recover(early.runId, PLAN, early.token, 0, stop)).resolves.toBe('mismatch');
    expect(await raw(early.runId)).toEqual(before);
    await model().collection.deleteMany({});

    const { runId, token } = await written();
    for (const refused of [
      { ...stop, stepIndex: 0 },
      { ...stop, stage: 'other' as never },
    ]) {
      await expect(repository().release(runId, token, 3, refused)).resolves.toBe('mismatch');
      await expect(repository().recover(runId, PLAN, token, 3, refused)).resolves.toBe('mismatch');
    }
    await expect(repository().release(runId, token, 3, stop)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ lastStop: stop, claim: null });
    const next = newClaim();
    await repository().claim(runId, PLAN, 'written', 3, next);
    await expect(repository().recover(runId, PLAN, next.token, 3, { ...stop, stage: 'backlink' })).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ lastStop: { stage: 'backlink' } });
  });

  it('moves one stage at a time, forward and back', async () => {
    const { runId, token } = await written();
    const move = (expected: ImportFinishProgress, next: ImportFinishProgress) => repository().markFinishProgress(runId, PLAN, token, 3, expected, next);
    await expect(move(pending, linked)).resolves.toBe('ok');
    for (const search of ['rebuilt', 'live-query', 'not-applicable'] as const) {
      await expect(move(linked, { ...linked, search })).resolves.toBe('ok');
      await expect(repository().read(runId)).resolves.toMatchObject({ state: 'written', finishProgress: { ...linked, search }, claim: { token } });
      await expect(move({ ...linked, search }, linked)).resolves.toBe('ok');
    }
    await expect(move(linked, pending)).resolves.toBe('ok');
    await expect(move(pending, { ...pending, search: 'live-query' })).resolves.toBe('ok');
  });

  it('changes nothing for another token, plan, index, state or progress, or a step that is not one', async () => {
    const { runId, token } = await written(ready);
    const before = await raw(runId);
    const back = { ...ready, search: 'pending' } as const;
    const move = (...[expected, next]: [ImportFinishProgress, ImportFinishProgress]) => repository().markFinishProgress(runId, PLAN, token, 3, expected, next);
    const refused = [
      repository().markFinishProgress(runId, PLAN, randomUUID(), 3, ready, back),
      repository().markFinishProgress(runId, digest('d'), token, 3, ready, back),
      repository().markFinishProgress(runId, PLAN, token, 2, ready, back),
      repository().markFinishProgress('x', PLAN, token, 3, ready, back),
      move(linked, { ...linked, search: 'rebuilt' }),
      move(ready, ready),
      move(ready, { ...ready, search: 'live-query' }),
      move(ready, { ...ready, backlink: 'pending', search: 'pending' }),
      move(ready, done),
      move(done, { ...done, search: 'pending' }),
      move(ready, { ...ready, search: 'maybe' as never }),
      repository().completeImportRun(runId, PLAN, randomUUID(), 3, ready),
      repository().completeImportRun(runId, digest('d'), token, 3, ready),
      repository().completeImportRun(runId, PLAN, token, 2, ready),
      repository().completeImportRun(runId, PLAN, token, 3, { ...ready, search: 'live-query' }),
      repository().completeImportRun(runId, PLAN, token, 3, linked),
      repository().completeImportRun(runId, PLAN, token, 3, done),
    ];
    await expect(Promise.all(refused)).resolves.toEqual(refused.map(() => 'mismatch'));
    expect(await raw(runId)).toEqual(before);

    await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: { claim: null } });
    const early = await releasedRun('writing', 1);
    const claim = newClaim();
    await repository().claim(early.runId, PLAN, 'writing', 1, claim);
    await expect(repository().markFinishProgress(early.runId, PLAN, claim.token, 1, pending, linked)).resolves.toBe('mismatch');
  });

  it('completes the run once, and nothing takes it back', async () => {
    const { runId, token } = await written(ready);
    await model().collection.updateOne({ _id: new Types.ObjectId(runId) }, { $set: { lastStop: { stepIndex: null, code: 'x', stage: 'final-check' } } });
    await expect(repository().completeImportRun(runId, PLAN, token, 3, ready)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'complete', finishProgress: done, claim: null, lastStop: null });

    const again = newClaim();
    await expect(repository().claim(runId, PLAN, 'complete', 3, again)).resolves.toBe('ok');
    const before = await raw(runId);
    const refused = [
      repository().markWriting(runId, again.token, 3),
      repository().advance(runId, again.token, 3, 3),
      repository().finish(runId, again.token, 2, 3, 'writing'),
      repository().markFinishProgress(runId, PLAN, again.token, 3, ready, { ...ready, search: 'pending' }),
      repository().completeImportRun(runId, PLAN, again.token, 3, ready),
      repository().discard(runId, again.token, 3),
      repository().release(runId, again.token, 3, { stepIndex: null, code: 'x', stage: 'search' }),
    ];
    await expect(Promise.all(refused)).resolves.toEqual(refused.map(() => 'mismatch'));
    expect(await raw(runId)).toEqual(before);
    await expect(repository().release(runId, again.token, 3, null)).resolves.toBe('ok');
    await expect(repository().read(runId)).resolves.toMatchObject({ state: 'complete', finishProgress: done });
  });

  it('settles a write whose answer was lost by reading the row back', async () => {
    const { runId, token } = await written();
    const move = () => repository().markFinishProgress(runId, PLAN, token, 3, pending, linked);
    failWrite('updateOne', 'before');
    await expectCode(move(), 'storage-error');
    failWrite('updateOne', 'after');
    await expect(move()).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().markFinishProgress(runId, PLAN, randomUUID(), 3, linked, pending)).resolves.toBe('mismatch');

    await repository().markFinishProgress(runId, PLAN, token, 3, linked, ready);
    await repository().markFinishProgress(runId, PLAN, token, 3, linked, { ...linked, search: 'rebuilt' });
    failWrite('updateOne', 'before');
    await expectCode(repository().completeImportRun(runId, PLAN, token, 3, ready), 'storage-error');
    failWrite('updateOne', 'after');
    await expect(repository().completeImportRun(runId, PLAN, token, 3, ready)).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().completeImportRun(runId, PLAN, token, 3, ready)).resolves.toBe('ok');
    failWrite('updateOne', 'before');
    await expect(repository().completeImportRun(runId, PLAN, token, 3, { ...ready, search: 'live-query' })).resolves.toBe('mismatch');
  });
});

describe('write options (AC-9)', () => {
  it('asks for a journaled majority acknowledgement on every write and opens no session', async () => {
    const writeConcern = { w: 'majority', j: true };
    const insertMany = jest.spyOn(model(), 'insertMany');
    const updateOne = jest.spyOn(model(), 'updateOne');
    const deleteOne = jest.spyOn(model(), 'deleteOne');
    const startSession = jest.spyOn(model().db, 'startSession');

    const { runId, token } = await insertRun();
    await repository().markWriting(runId, token, 0);
    await repository().advance(runId, token, 0, 3);
    await repository().advance(runId, token, 1, 3);
    await repository().release(runId, token, 2, null);
    const next = newClaim();
    await repository().claim(runId, PLAN, 'writing', 2, next);
    await repository().recover(runId, PLAN, next.token, 2, null);
    const last = newClaim();
    await repository().claim(runId, PLAN, 'writing', 2, last);
    await expect(repository().finish(runId, last.token, 2, 3, 'writing')).resolves.toBe('ok');
    const discarded = await insertRun();
    await expect(repository().discard(discarded.runId, discarded.token, 0)).resolves.toBe('ok');

    expect(insertMany.mock.calls.map((call) => call[1])).toEqual([{ writeConcern }, { writeConcern }]);
    expect(updateOne.mock.calls.map((call) => call[2])).toEqual(updateOne.mock.calls.map(() => ({ writeConcern })));
    expect(updateOne).toHaveBeenCalledTimes(8);
    expect(deleteOne.mock.calls.map((call) => call[1])).toEqual([{ writeConcern }]);
    expect(startSession).not.toHaveBeenCalled();
  });
});

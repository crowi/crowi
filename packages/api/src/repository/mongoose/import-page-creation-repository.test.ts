import mongoose, { Types } from 'mongoose';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { readPublishedImportPageEvidence } from 'src/repository/mongoose/import-page-creation-repository';
import type { PlannedPageCreation } from 'src/service/import/page-publication';
import { createAdminAuthorizationDispatcher, createPolicyEditResumer } from 'src/service/page-access/admin-operations';
import { buildRecoveryReport } from 'src/service/page-access/recovery-inventory';
import { ensureUserHomeAccess } from 'src/service/page-access/user-home-access';
import * as sequenceModule from 'src/service/page-history/content-sequence';
import * as materializeModule from 'src/service/page-history/materialize';
import { binding, clearCollections, collectionOf, hexOf, makeUser, newId, pageUnder } from 'src/test/authorization-fixtures';
import { EXECUTION_AT, hexId, TestImportRun } from 'src/test/import-fixtures';
import {
  INHERIT,
  interceptWrites,
  nthWrite,
  OWN,
  oid,
  type PageCreationActors,
  pageCreationWorld,
  raw,
  registerPageCreationHooks,
  WRITE_COLLECTIONS,
} from 'src/test/import-page-helpers';
import { crowi } from 'src/test/setup';

/** What an imported Page's creation stores, refuses and leaves alone, on the real store. */

describe('imported page creation: stored state and refusals', () => {
  const actors = {} as PageCreationActors;
  const world = pageCreationWorld(actors);
  const { plan, planOf, counts, expectDone, resume, stopBefore, clear } = world;
  registerPageCreationHooks(actors);

  it('keeps a stopped creation listed as pending with no stale or adopt marker, at every R-4 boundary', async () => {
    const boundaries = [nthWrite('pageaccesssnapshotmanifests'), nthWrite('pageaccessgrants'), nthWrite('pageaccesspolicies')];
    for (const stop of boundaries) {
      await clear();
      const { run, step } = await plan();
      await stopBefore(run, step, stop);
      for (const recovery of [false, true]) {
        if (recovery) await raw('authorizationoperations').updateMany({}, { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'x' } });
        const report = await buildRecoveryReport(crowi);
        expect(report.categories['stale-marker'].items).toEqual([]);
        expect(report.categories['pending-creation'].items.map((item) => [item.code, item.repairActions])).toEqual([['creation-import-unpublished', []]]);
        for (const category of Object.values(report.categories)) {
          for (const item of category.items) expect(item.repairActions.map((action) => action.kind)).not.toContain('adopt-marker');
        }
      }
    }
  });

  it('never fails a stopped import operation through the ordinary resumers, and takes the same identity back', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('pageaccesssnapshotmanifests'));
    const operation = () => collectionOf('authorizationoperations').findOne({}) as Promise<Record<string, any>>;
    const dispatcher = createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
    const pending = await operation();
    await dispatcher.dispatch(pending as never, pending.lease.token);
    await createPolicyEditResumer().resume(crowi, pending as never, pending.lease.token);
    expect(await operation()).toMatchObject({ state: 'pending', result: null });
    await resume(run, step);
    await expectDone(run, step);
    expect(hexOf((await operation())._id)).toBe(hexOf(pending._id));
  });

  it('stops on an incomplete complete manifest instead of filling it in', async () => {
    const { run, step } = await plan({ own: [binding('user', actors.reader._id, 'manage'), binding('user', actors.author._id, 'read')] });
    await stopBefore(run, step, nthWrite('pageaccesspolicies'));
    const manage = { level: 'manage', policyId: oid((step.policy as { allocation: { policyId: string } }).allocation.policyId) };
    expect((await collectionOf('pageaccessgrants').deleteOne(manage)).deletedCount).toBe(1);
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'policy-snapshot-conflict' });
    expect(await collectionOf('pageaccessgrants').countDocuments(manage)).toBe(0);
  });

  it('writes the missing grant of a manifest stopped partway through its grants', async () => {
    const { run, step } = await plan({ own: [binding('user', actors.reader._id, 'manage'), binding('user', actors.author._id, 'read')] });
    // The second manifest write is the one that completes it.
    await stopBefore(run, step, nthWrite('pageaccesssnapshotmanifests', 2));
    const { policy } = step as { policy: { allocation: { policyId: string }; bindings: readonly { principalId: string; level: string }[] } };
    const grants = () =>
      collectionOf('pageaccessgrants')
        .find({ policyId: oid(policy.allocation.policyId) })
        .toArray();
    const stored = async () => (await grants()).map((grant) => `${String(grant.principalId)}:${grant.level}`).sort();
    await collectionOf('pageaccessgrants').deleteOne({ _id: (await grants())[0]._id });
    expect(await stored()).toHaveLength(1);
    expect((await collectionOf('pageaccesssnapshotmanifests').findOne({ policyId: oid(policy.allocation.policyId) }))?.state).toBe('writing');

    await resume(run, step);
    expect(await stored()).toEqual(policy.bindings.map((b) => `${b.principalId}:${b.level}`).sort());
    expect(await counts()).toMatchObject({ pages: 1, revisions: 1, policies: 1, operations: 1, audits: 1 });
    expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: oid(policy.allocation.policyId) })).toBe(1);
  });

  it('refuses a policy id held by the head of another scope and leaves that head alone', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('pageaccesspolicies'));
    const anchorPageId = newId();
    const policyId = oid((step.policy as { allocation: { policyId: string } }).allocation.policyId);
    await collectionOf('pageaccesspolicies').insertOne({
      _id: policyId,
      scopeKey: `page:${anchorPageId.toHexString()}`,
      anchorPageId,
      headRevision: hexId(),
      authorizationEpoch: 1,
      headPrincipals: [],
    });
    const held = await collectionOf('pageaccesspolicies').findOne({ _id: policyId });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'policy-snapshot-conflict' });
    expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.creationReceipt.state).toBe('prepared');
    expect(await collectionOf('pageaccesspolicies').findOne({ _id: policyId })).toEqual(held);
  });

  it('refuses a duplicate head for the same Page', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('pageaccesspolicies'));
    await collectionOf('pageaccesspolicies').insertOne({
      _id: newId(),
      scopeKey: `page:${step.page.pageId}`,
      anchorPageId: oid(step.page.pageId),
      headRevision: hexId(),
      authorizationEpoch: 1,
      headPrincipals: [],
    });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'policy-snapshot-conflict' });
    expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.creationReceipt.state).toBe('prepared');
  });

  it('persists the source projection at R-1 while keeping the Page hidden, and stores an unknown date as false only', async () => {
    for (const dateKnown of [true, false]) {
      const { run, step } = await plan({ path: `/import/dated-${dateKnown}`, dateKnown });
      await stopBefore(run, step, nthWrite('authorizationoperations'));
      const page = (await raw('pages').findOne({ _id: oid(step.page.pageId) })) as Record<string, any>;
      const revision = (await raw('revisions').findOne({ _id: oid(step.seed.revisionId) })) as Record<string, any>;
      expect(page).toMatchObject({ path: step.page.internalPath, grant: 1, grantedUsers: [], status: 'published' });
      expect(page.revision ?? null).toBeNull();
      expect([page.createdAt.toISOString(), page.updatedAt.toISOString()]).toEqual([step.page.createdAt, step.seed.createdAt]);
      expect(hexOf(page.lastUpdateUser)).toBe(step.seed.authorId);
      expect(revision.authorizationStage.id.toString()).toBe(step.seed.stageId);
      expect(revision.parentRevisionId).toBeNull();
      expect('dateKnown' in revision).toBe(!dateKnown);
      expect(revision.meta).toMatchObject({ toc: [], wikiLinks: [] });
      await resume(run, step);
      expect('dateKnown' in (await raw('revisions').findOne({ _id: oid(step.seed.revisionId) }))!).toBe(!dateKnown);
      await clear();
    }
  });

  it.each([
    ['known', 'R-2 (stage only)', true, nthWrite('pages')],
    ['known', 'published', true, nthWrite('authorizationauditevents')],
    ['unknown', 'R-2 (stage only)', false, nthWrite('pages')],
    ['unknown', 'published', false, nthWrite('authorizationauditevents')],
  ])('resumes a %s date from %s and refuses the opposite flag or null', async (_known, _name, dateKnown, stop) => {
    const { run, step } = await plan({ dateKnown });
    await stopBefore(run, step, stop);
    const revision = { _id: oid(step.seed.revisionId) };
    // An absent flag reads as a known date, so it is the opposite of an unknown one.
    const bad = dateKnown ? [{ $set: { dateKnown: false } }] : [{ $set: { dateKnown: true } }, { $unset: { dateKnown: '' as const } }];
    for (const change of [...bad, { $set: { dateKnown: null } }]) {
      await raw('revisions').updateOne(revision, change);
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-seed-conflict' });
    }
    // A known date is also accepted when the flag is explicitly true.
    await raw('revisions').updateOne(revision, { $set: { dateKnown } });
    await resume(run, step);
    expect((await raw('revisions').findOne(revision))?.dateKnown).toBe(dateKnown);
  });

  it.each([
    ['a foreign stage id', { 'authorizationStage.id': newId() }],
    ['a foreign stage owner', { 'authorizationStage.importCreationId': newId() }],
    ['another body', { body: 'somebody else wrote this' }],
    ['another author', { author: newId() }],
    ['another date', { createdAt: new Date('2000-01-01T00:00:00.000Z') }],
    ['another meta', { 'meta.wikiLinks': ['/somewhere/else'] }],
  ])('stops at R-2 on %s and writes nothing', async (_name, change) => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('pages'));
    await raw('revisions').updateOne({ _id: oid(step.seed.revisionId) }, { $set: change });
    const writes = interceptWrites();
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-seed-conflict' });
    writes.restore();
    expect(writes.written).toEqual([]);
  });

  it.each([
    ['a foreign receipt', { 'creationReceipt.fingerprint': 'f'.repeat(64) }, 'receipt-conflict'],
    ['another run as owner', { 'creationReceipt.importOwner.valuesDigest': 'e'.repeat(64) }, 'receipt-conflict'],
    ['a fenced creation', { 'creationReceipt.lastFencedBy': newId() }, 'creation-scope-changed'],
    ['a cancelled creation', { 'creationReceipt.state': 'cancelled' }, 'receipt-conflict'],
    ['a changed marker', { 'accessPolicyTransition.fence': 'other' }, 'target-changed'],
  ])('refuses %s at R-3 without publishing', async (_name, change, code) => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('authorizationoperations'));
    await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: change });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code });
    expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.path).toBe(step.page.internalPath);
  });

  it('refuses a receipt whose stage is gone, at R-3', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('authorizationoperations'));
    await raw('revisions').deleteOne({ _id: oid(step.seed.revisionId) });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-seed-conflict' });
  });

  it('creates a Page below a user page that follows the default', async () => {
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    const { _id: owner } = actors.creator;
    const { username } = (await raw('users').findOne({ _id: owner })) as unknown as { username: string };
    const home = await pageUnder(root as PolicySnapshotHead, { path: `/user/${username}`, creator: owner });
    crowi.authorizationInvalidation = { publish: async () => undefined } as never;
    try {
      expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
    } finally {
      crowi.authorizationInvalidation = null;
    }

    const { run, step } = await plan({ path: `/user/${username}/imported` });
    expect(step.parentScope.anchorPageId).toBe(hexOf(home));
    await run.execute(step);
    expect(await raw('pages').findOne({ _id: oid(step.page.pageId) })).toMatchObject({
      path: `/user/${username}/imported`,
      creationReceipt: { state: 'published' },
    });
  });

  it('refuses a changed parent scope of an inherited creation before anything is published', async () => {
    const { run, step } = await planOf(INHERIT);
    const moved = { ...step.parentScope, headRevision: hexId() };
    const changed: PlannedPageCreation = { ...step, parentScope: moved, policy: { kind: 'inherit', scope: moved } };
    run.plan[0] = changed;
    await expect(run.execute(changed)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-scope-changed' });
    expect(await counts()).toMatchObject({ pages: 0, revisions: 0 });
  });

  it.each([
    ['no stage, so nothing is released', 'none'],
    ['a stage of another attempt', 'foreign-stage'],
    ['a changed seed', 'body'],
    ['a moved pointer', 'pointer'],
    ['a sequence that is not the planned one', 'sequence'],
    ['a receipt that is not this import', 'receipt'],
  ])('leaves the published seed alone when %s', async (_name, broken) => {
    const { run, step } = await plan();
    // Stopped before the publication's own stage release: published, staged, unnumbered.
    await stopBefore(run, step, (written) => nthWrite('pages', 2)(written) + 1);
    const seedId = oid(step.seed.revisionId);
    const pageId = oid(step.page.pageId);
    if (broken === 'none') await raw('revisions').updateOne({ _id: seedId }, { $unset: { authorizationStage: '' } });
    if (broken === 'foreign-stage') await raw('revisions').updateOne({ _id: seedId }, { $set: { 'authorizationStage.id': newId() } });
    if (broken === 'body') await raw('revisions').updateOne({ _id: seedId }, { $set: { body: 'tampered' } });
    if (broken === 'pointer') await raw('pages').updateOne({ _id: pageId }, { $set: { revision: newId() } });
    if (broken === 'sequence') await raw('pages').updateOne({ _id: pageId }, { $set: { historySequence: 7 } });
    if (broken === 'receipt') await raw('pages').updateOne({ _id: pageId }, { $set: { 'creationReceipt.fingerprint': 'f'.repeat(64) } });
    const staged = (await raw('revisions').findOne({ _id: seedId }))?.authorizationStage;
    const result = await run.execute(step);
    if (broken === 'none') {
      expect(result.kind).toBe('applied');
    } else {
      expect(result.kind).not.toBe('applied');
      expect((await raw('revisions').findOne({ _id: seedId }))?.authorizationStage).toEqual(staged);
      expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(0);
    }
  });

  it('reports a published page whose seed is still staged as incomplete in verify and as a completed step, writing nothing', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, (written) => nthWrite('pages', 2)(written) + 1);
    expect((await raw('revisions').findOne({ _id: oid(step.seed.revisionId) }))?.authorizationStage).toBeDefined();
    const writes = interceptWrites();
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-history-incomplete' });
    run.completedSteps = 1;
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-history-incomplete' });
    writes.restore();
    expect(writes.written).toEqual([]);
    run.completedSteps = 0;
    await resume(run, step);
    await expectDone(run, step);
  });

  /** Published with its seed still staged, then taken as far as `point` by the real allocator. */
  const stagedAt = async (point: 'Q-2' | 'Q-2 with the sequence saved' | 'Q-3') => {
    const { run, step } = await plan();
    await stopBefore(run, step, (written) => nthWrite('pages', 2)(written) + 1);
    const seedId = oid(step.seed.revisionId);
    const reservation = {
      entryId: oid(step.seed.historyEntryId),
      operationId: step.seed.historyOperationId,
      occurredAt: new Date(EXECUTION_AT),
    };
    const drain = point === 'Q-3' ? null : jest.spyOn(materializeModule, 'materializePendingEntry').mockRejectedValueOnce(new Error('stopped'));
    await sequenceModule.allocateContentSequence(crowi, oid(step.page.pageId), seedId, { importReservation: reservation });
    drain?.mockRestore();
    if (point === 'Q-2 with the sequence saved') {
      await raw('revisions').updateOne({ _id: seedId }, { $set: { historySequence: 1, historyOperationId: step.seed.historyOperationId } });
    }
    expect((await raw('revisions').findOne({ _id: seedId }))?.authorizationStage).toBeDefined();
    const outbox = async () => (await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.pendingHistoryEntry ?? null;
    expect((await outbox()) === null).toBe(point === 'Q-3');
    return { run, step, seedId, outbox };
  };

  it.each(['Q-2', 'Q-2 with the sequence saved', 'Q-3'] as const)('releases the stage and settles the same sequence from %s', async (point) => {
    const { run, step } = await stagedAt(point);
    const allocate = jest.spyOn(sequenceModule, 'allocateContentSequence');
    const materialize = jest.spyOn(materializeModule, 'materializePendingEntry');
    await resume(run, step);
    expect(allocate).not.toHaveBeenCalled();
    expect(materialize).toHaveBeenCalledTimes(point === 'Q-3' ? 0 : 1);
    await expectDone(run, step);
  });

  it.each([
    ['an entry under another id', 'pendingHistoryEntry.entryId', () => newId()],
    ['an entry of another operation', 'pendingHistoryEntry.operationId', () => 'another-operation'],
    ['an entry of another revision', 'pendingHistoryEntry.revisionId', () => newId()],
    ['an entry under another sequence', 'pendingHistoryEntry.sequence', () => 2],
  ])('leaves %s in the outbox undrained and unaudited', async (_name, field, value) => {
    const { run, step, outbox } = await stagedAt('Q-2');
    await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { [field]: value() } });
    const before = await outbox();
    const materialize = jest.spyOn(materializeModule, 'materializePendingEntry');
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-history-incomplete' });
    expect(await outbox()).toEqual(before);
    expect(materialize).not.toHaveBeenCalled();
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(0);
  });

  it.each([
    ['another history operation', { historyOperationId: 'another-operation' }, 'page-history-incomplete'],
    ['another Page as its owner', { page: newId() }, 'creation-seed-conflict'],
  ])('refuses a seed naming %s', async (_name, change, code) => {
    const { run, step, seedId, outbox } = await stagedAt('Q-2 with the sequence saved');
    await raw('revisions').updateOne({ _id: seedId }, { $set: change });
    const before = await outbox();
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code });
    expect(await outbox()).toEqual(before);
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(0);
  });

  it('does not count the step done when the allocator refuses the sequence', async () => {
    const { run, step } = await plan();
    const allocate = jest.spyOn(sequenceModule, 'allocateContentSequence').mockResolvedValue({ allocated: false, reason: 'contended' });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-history-incomplete' });
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(0);
    allocate.mockRestore();
    await resume(run, step);
    await expectDone(run, step);
  });

  it('refuses a Page still being created at the same path by someone else', async () => {
    const { run, step } = await plan();
    await raw('pages').insertOne({ path: '/_crowi-internal/creation/other', creationReceipt: { requestedPath: step.page.path, state: 'prepared' } });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-path-conflict' });
    expect(await raw('revisions').countDocuments({})).toBe(0);
  });

  it('reads the first publication of an imported Page, and nothing of a prepared or foreign one', async () => {
    const { run, step } = await plan();
    await stopBefore(run, step, nthWrite('authorizationoperations'));
    expect(await readPublishedImportPageEvidence(crowi, step)).toMatchObject({ page: { kind: 'foreign', code: 'receipt-conflict' } });
    await resume(run, step);
    const own = { kind: 'own' };
    expect(await readPublishedImportPageEvidence(crowi, step)).toEqual({
      page: { kind: 'own', state: 'published' },
      manifest: { kind: 'own', state: 'complete' },
      grants: { kind: 'own', complete: true },
      policy: own,
    });
    await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { 'creationReceipt.fingerprint': 'f'.repeat(64) } });
    // The fingerprint needs the prepared body; a receipt of other declared values does not.
    await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { 'creationReceipt.importOwner.valuesDigest': 'e'.repeat(64) } });
    expect(await readPublishedImportPageEvidence(crowi, step)).toMatchObject({ page: { kind: 'foreign', code: 'receipt-conflict' } });
  });

  it('publishes a policy nobody can manage only when the plan confirmed it', async () => {
    const own = [binding('user', actors.reader._id, 'read')];
    const refused = await plan({ own });
    await expect(refused.run.execute(refused.step)).resolves.toMatchObject({ kind: 'conflict', code: 'plan-value-invalid' });
    expect(await counts()).toMatchObject({ policies: 0, audits: 0 });
    await clear();
    const confirmed = await plan({ own, managerlessConfirmed: true });
    await resume(confirmed.run, confirmed.step);
    await expectDone(confirmed.run, confirmed.step);
  });

  it.each([OWN, INHERIT])('takes a lost acknowledgement of the audit append to done, and refuses another audit under the id (%s)', async (kind) => {
    const first = await planOf(kind);
    const stop = nthWrite('authorizationauditevents');
    await stopBefore(first.run, first.step, (written) => stop(written) + 1);
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(1);
    await resume(first.run, first.step);
    await expectDone(first.run, first.step);

    await collectionOf('authorizationauditevents').updateOne({}, { $set: { 'target.pageId': newId() } });
    await expect(first.run.execute(first.step)).resolves.toMatchObject({ kind: 'conflict', code: 'audit-conflict' });
  });

  it('refuses an operation or audit already standing under an inherited creation id before writing anything', async () => {
    const { run, step } = await planOf(INHERIT);
    await collectionOf('authorizationauditevents').insertOne({
      operationId: step.page.creationId,
      at: new Date(),
      kind: 'role.create',
      target: {},
      outcome: 'succeeded',
    });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'audit-conflict' });
    expect(await raw('revisions').countDocuments({})).toBe(0);
  });

  it.each([OWN, INHERIT])('goes on when only the answer of the audit append was lost, and stops when the row never landed (%s)', async (kind) => {
    const trace = async () => {
      const full = await planOf(kind);
      const writes = interceptWrites();
      await full.run.execute(full.step);
      writes.restore();
      await clear();
      return nthWrite('authorizationauditevents')(writes.written);
    };
    const at = await trace();

    const lost = await planOf(kind);
    const ack = interceptWrites({ at, when: 'lost-ack' });
    await expect(lost.run.execute(lost.step).finally(ack.restore)).resolves.toMatchObject({ kind: 'applied' });
    await expectDone(lost.run, lost.step);
    await clear();

    const missing = await planOf(kind);
    const stop = interceptWrites({ at, when: 'before' });
    await expect(missing.run.execute(missing.step).finally(stop.restore)).resolves.toMatchObject({ kind: 'recovery-required', code: 'storage-error' });
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(0);
  });

  it('looks for a taken reservation without examining the published Pages', async () => {
    const { run, step } = await plan();
    await raw('pages').insertMany(
      Array.from({ length: 50 }, (_, n) => ({ path: `/published/${n}`, creationReceipt: { creationId: newId(), state: 'published' } })),
    );
    const collection = raw('pages');
    const findOne = jest.spyOn(collection, 'findOne');
    await run.execute(step);
    const filter = findOne.mock.calls
      .map(([query]) => query as Record<string, any>)
      .find((query) => JSON.stringify(query).includes('creationReceipt.creationId'));
    findOne.mockRestore();
    const explained = await collection.find(filter!).limit(1).explain('executionStats');
    // The Page of the step itself is the only row the reserved values can reach.
    expect(explained.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
  });

  describe('readers of the planned policy (C9)', () => {
    const extra: Types.ObjectId[] = [];
    const addAccounts = async (count: number) => {
      const rows = Array.from({ length: count }, () => {
        const _id = newId();
        extra.push(_id);
        const tag = `bulk${_id.toHexString()}`;
        return { _id, username: tag, name: tag, email: `${tag}@example.com`, status: crowi.model('User').STATUS_ACTIVE as number };
      });
      await raw('users').insertMany(rows);
    };
    afterEach(async () => {
      await raw('users').deleteMany({ _id: { $in: extra.splice(0) } });
    });

    const roleBound = async () => {
      const run = new TestImportRun(crowi);
      const role = run.role();
      expect((await run.run(role)).kind).toBe('applied');
      const step = await run.page({
        path: '/import/many',
        creatorId: actors.creator._id,
        own: [binding('role', oid((role as { roleId: string }).roleId), 'read'), binding('user', actors.reader._id, 'manage')],
      });
      return { run, step };
    };

    /** The reads of accounts, actor states, relations and Roles one execution of the step issues. */
    const readsOfExecution = async () => {
      const { run, step } = await roleBound();
      run.coverage.set(step.page.pageId, await run.coverageOf(step.page.pageId));
      const names = ['users', 'userauthorizationstates', 'rolememberships', 'roles'];
      const spies = names.flatMap((name) => [jest.spyOn(raw(name), 'find'), jest.spyOn(raw(name), 'findOne')]);
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'applied' });
      const reads = names.map((_name, n) => spies[2 * n]!.mock.calls.length + spies[2 * n + 1]!.mock.calls.length);
      spies.forEach((spy) => spy.mockRestore());
      await clear();
      return reads;
    };

    it('reads accounts, states and relations once per block of a hundred principals, never once per principal', async () => {
      const few = await readsOfExecution();
      // Three blocks: the accounts of this file plus 250.
      await addAccounts(250);
      const many = await readsOfExecution();
      for (const [n, reads] of many.entries()) expect(reads).toBeLessThanOrEqual(few[n]! * 3);
    });

    it.each(['generation', 'relation'] as const)('finds a drifting %s of a principal beyond the first block', async (drift) => {
      await addAccounts(150);
      const { run, step } = await roleBound();
      const last = extra[extra.length - 1]!;
      if (drift === 'generation') run.overrides.set(hexOf(last), { userId: hexOf(last), expectedGeneration: 4 });
      else {
        const roleId = (step.policy as { bindings: readonly { principalType: string; principalId: string }[] }).bindings.find(
          (b) => b.principalType === 'role',
        )!.principalId;
        await collectionOf('rolememberships').insertOne({ roleId: oid(roleId), userId: last, present: true, actorGeneration: 0 });
      }
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
      expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.creationReceipt.state).toBe('prepared');
    });

    const stopsBeforePublication = async (configure: (run: TestImportRun, step: PlannedPageCreation) => Promise<void>, code = 'page-access-mismatch') => {
      const { run, step } = await plan();
      await configure(run, step);
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code });
      expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.creationReceipt.state).toBe('prepared');
    };

    it('publishes only when every projected actor gets the planned level, and never otherwise', async () => {
      await stopsBeforePublication(async (run) => {
        run.overrides.set(hexOf(actors.creator._id), { userId: hexOf(actors.creator._id), expectedLevel: 'manage' });
      });
    });

    it.each([
      ['the generation', { expectedGeneration: 4 }],
      ['the roles', { expectedRoleIds: [new Types.ObjectId().toHexString()] }],
    ])('refuses drift of %s', async (_name, drift) => {
      await stopsBeforePublication(async (run) => {
        run.overrides.set(hexOf(actors.reader._id), { userId: hexOf(actors.reader._id), ...drift });
      });
    });

    it.each(['a Role in the state without a present relation', 'a present relation without the Role in the state'])('refuses %s', async (name) => {
      const run = new TestImportRun(crowi);
      // An account of its own: membership rows outlive a test.
      const user = await makeUser(crowi);
      const person = run.mapPerson({
        userId: hexOf(user._id),
        username: user.username,
        name: user.name,
        email: user.email,
        status: user.status as number,
        admin: false,
      });
      const role = run.role();
      const roleId = oid((role as { roleId: string }).roleId);
      for (const step of [person, role, run.membership(hexOf(user._id), role)]) expect((await run.run(step)).kind).toMatch(/applied/);
      const step = await run.page({
        path: '/import/relation',
        creatorId: actors.creator._id,
        own: [binding('role', roleId, 'read'), binding('user', actors.reader._id, 'manage')],
      });
      const relationMissing = name.startsWith('a Role');
      const rows = collectionOf(relationMissing ? 'rolememberships' : 'userauthorizationstates');
      const filter = { userId: user._id };
      const consistent = (await rows.findOne(filter))!;
      if (relationMissing) await rows.deleteOne(filter);
      else await rows.updateOne(filter, { $set: { roleIds: [] } });

      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
      expect((await raw('pages').findOne({ _id: oid(step.page.pageId) }))?.creationReceipt.state).toBe('prepared');
      await rows.replaceOne(filter, consistent, { upsert: true });
      await resume(run, step);
    });

    it('refuses an active account the projection does not cover before writing anything', async () => {
      const { run, step } = await plan();
      const coverage = await run.coverageOf(step.page.pageId);
      run.coverage.set(step.page.pageId, { ...coverage, principals: coverage.principals.filter((p) => p.userId !== hexOf(actors.creator._id)) });
      const writes = interceptWrites();
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
      writes.restore();
      expect(writes.written).toEqual([]);
    });

    it('refuses everyone given another level than the plan expects', async () => {
      await stopsBeforePublication(async (run, step) => {
        run.coverage.set(step.page.pageId, { ...(await run.coverageOf(step.page.pageId)), everyoneLevel: 'read' });
      });
    });

    it('judges a suspended person as active again, where an inherited exact read overrides a Role that gives more', async () => {
      const suspended = await makeUser(crowi);
      const everyone = (await readEveryoneRole(crowi))!;
      const run = new TestImportRun(crowi);
      // Bindings to a suspended account cannot be newly written, so the account is bound before it is suspended.
      const parent = await run.page({
        path: '/import/held',
        creatorId: actors.creator._id,
        own: [binding('role', everyone._id, 'edit'), binding('user', suspended._id, 'read'), binding('user', actors.reader._id, 'manage')],
      });
      expect((await run.run(parent)).kind).toBe('applied');
      await crowi.model('User').updateOne({ _id: suspended._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
      const child = await run.page({ path: '/import/held/child', creatorId: actors.creator._id });
      run.futureActive.push(hexOf(suspended._id));
      // What the Role would give: the exact binding has to win over it.
      run.overrides.set(hexOf(suspended._id), { userId: hexOf(suspended._id), expectedLevel: 'edit' });
      await expect(run.execute(child)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
      run.overrides.set(hexOf(suspended._id), { userId: hexOf(suspended._id), expectedLevel: 'read' });
      await resume(run, child);
    });
  });

  it('writes nothing outside the collections of a creation and dispatches no events, search work or backlinks', async () => {
    const listNames = async () => (await mongoose.connection.db!.listCollections().toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'));
    const snapshot = async () =>
      Object.fromEntries(
        await Promise.all(
          (await listNames()).map(async (name) => [
            name,
            await raw(name)
              .find({}, { sort: { _id: 1 } })
              .toArray(),
          ]),
        ),
      );
    const before = await snapshot();
    const emit = jest.spyOn(crowi.event('Page'), 'emit');
    const { run, step } = await plan();
    await run.execute(step);
    await run.execute(step);
    const after = await snapshot();
    const allowed = new Set([...WRITE_COLLECTIONS, 'authorizationoperations', 'pageoperationgates', 'pointeroperationgates']);
    // A collection the run itself created is compared with an empty one.
    for (const name of Object.keys(after)) {
      if (!allowed.has(name as never)) expect([name, after[name]]).toEqual([name, before[name] ?? []]);
    }
    expect(emit).not.toHaveBeenCalled();
    expect(await raw('pagehistoryevents').countDocuments({})).toBe(0);
  });

  it('keeps the date of the imported version, past or unknown, when an ordinary edit moves the history forward', async () => {
    for (const [createdAt, dateKnown] of [
      [EXECUTION_AT, true],
      ['2019-03-05T06:07:08.009Z', true],
      ['2019-03-05T06:07:08.009Z', false],
    ] as const) {
      const { run, step } = await plan({
        path: `/import/edit-${createdAt.slice(0, 4)}-${dateKnown}`,
        dateKnown,
        own: [binding('user', actors.reader._id, 'manage')],
      });
      const seed = { ...step.seed, createdAt };
      run.prepared.set(seed.ref, { ...run.prepared.get(seed.ref)!, createdAt });
      const planned = { ...step, seed };
      run.plan[0] = planned;
      await resume(run, planned);
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const page = await Page.findById(step.page.pageId);
      const user = await crowi.model('User').findById(actors.reader._id);
      const revision = await Revision.prepareRevision(page!, 'edited later', user!, { format: 'markdown' });
      const { pushRevisionForTest } = jest.requireActual('src/test/page-write-helpers');
      await pushRevisionForTest(page, revision, user);
      const stored = (await raw('pages').findOne({ _id: oid(step.page.pageId) })) as Record<string, any>;
      expect(stored.historySequence).toBe(2);
      expect(stored.updatedAt.getTime()).toBeGreaterThan(Date.parse(createdAt));
      const imported = (await raw('revisions').findOne({ _id: oid(step.seed.revisionId) })) as Record<string, any>;
      expect([imported.createdAt.toISOString(), imported.dateKnown ?? true]).toEqual([createdAt, dateKnown]);
      await clear();
    }
  });
});

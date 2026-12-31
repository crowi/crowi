import { Types } from 'mongoose';
import { STATUS_PUBLISHED, STATUS_RENAMING } from 'src/models/page';
import { crowi, Fixture } from 'src/test/setup';
import { completeOperation, createPageHistoryOperation, resolvePageHistoryOperation, resumeStrandedTransitions } from './operation';
import type { CreateOperationInput } from './operation';
import { enterTransition } from './transition';
import type { PageTransitionInput } from './transition';
import { pushRevisionForTest } from 'src/test/page-write-helpers';

/**
 * RFC-0021 Phase 2c-2a — the operation record and the operator's sweep
 * (AC-20..AC-28, AC-31, AC-34, and the operation-layer halves of AC-17/AC-19).
 *
 * The runner-side halves (`already-settled` / `page-missing` outcomes) live in
 * `transition.test.ts`; what this file pins is what the sweep does with them.
 */
describe('service/page-history/operation (RFC-0021 Phase 2c-2a)', () => {
  let Page;
  let Revision;
  let PageHistoryEvent;
  let PageHistoryOperation;
  let user;
  let keySeq = 0;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');
    PageHistoryOperation = crowi.model('PageHistoryOperation');

    const [testUser] = await Fixture.generate('User', [{ name: 'Operation Tester', username: 'operation-tester', email: 'operation-tester@example.com' }]);
    user = testUser;
  });

  beforeEach(async () => {
    await Promise.all([PageHistoryEvent.deleteMany({}), PageHistoryOperation.deleteMany({})]);
  });

  /** 16-128 URL-safe characters, unique per call so tests never collide on the idempotency index. */
  const validKey = () => `idem-key-${String(keySeq++).padStart(6, '0')}-abcdefgh`;

  async function createReadyPage(path: string) {
    const page = await Page.create({
      path,
      creator: user._id,
      lastUpdateUser: user._id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      redirectTo: null,
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
    const revision = await Revision.prepareRevision(page, 'body', user, { format: 'markdown' });
    await pushRevisionForTest(page, revision, user);
    return Page.findById(page._id);
  }

  function createInput(pageId: Types.ObjectId, fromPath: string, toPath: string, overrides: Partial<CreateOperationInput> = {}): CreateOperationInput {
    return {
      actor: user._id,
      command: 'rename',
      idempotencyKey: validKey(),
      operationId: `op-${fromPath}-${toPath}`,
      requestFingerprint: `fp-${toPath}`,
      page: pageId,
      fromPath,
      toPath,
      fromStatus: STATUS_PUBLISHED,
      fromStatusPresent: true,
      toStatus: STATUS_PUBLISHED,
      createRedirect: false,
      source: 'web',
      ...overrides,
    };
  }

  function transitionInput(pageId: Types.ObjectId, operationId: string, fromPath: string, toPath: string): PageTransitionInput {
    return {
      pageId,
      operationId,
      kind: 'rename',
      fromPath,
      toPath,
      fromStatus: STATUS_PUBLISHED,
      fromStatusPresent: true,
      toStatus: STATUS_PUBLISHED,
      actor: user._id,
      source: 'web',
      buildEvent: () => ({ kind: 'page_renamed', payload: { fromPath, toPath, redirectCreated: false, subtree: false } }),
    };
  }

  async function recordRenameEvidence(pageId: Types.ObjectId, operationId: string, fromPath: string, toPath: string) {
    await PageHistoryEvent.create({
      page: pageId,
      sequence: 1,
      kind: 'page_renamed',
      actor: user._id,
      occurredAt: new Date(),
      operationId,
      source: 'web',
      payload: { fromPath, toPath, redirectCreated: false, subtree: false },
    });
  }

  describe('AC-20: resolve creates nothing', () => {
    test('an unknown key resolves to a miss and leaves the collection empty', async () => {
      const resolution = await resolvePageHistoryOperation(crowi, { actor: user._id, command: 'rename', idempotencyKey: validKey() }, 'fp');

      expect(resolution).toEqual({ kind: 'miss' });
      expect(await PageHistoryOperation.countDocuments({})).toBe(0);
    });
  });

  describe('AC-21: the unique index arbitrates a concurrent claim', () => {
    test('the loser re-reads the winner and compares fingerprints', async () => {
      const page = await createReadyPage('/operation/ac21');
      const key = validKey();
      const first = await createPageHistoryOperation(crowi, createInput(page._id, '/operation/ac21', '/operation/ac21-moved', { idempotencyKey: key }));
      expect(first.kind).toBe('created');

      // Same key, same request: the loser sees the winner, not an error.
      const sameRequest = await createPageHistoryOperation(
        crowi,
        createInput(page._id, '/operation/ac21', '/operation/ac21-moved', { idempotencyKey: key, operationId: 'op-loser' }),
      );
      expect(sameRequest.kind).toBe('lost');
      expect(sameRequest.kind === 'lost' && sameRequest.resolution.kind).toBe('in-flight');

      // Same key, different request: the fingerprint is what catches it.
      const otherRequest = await createPageHistoryOperation(
        crowi,
        createInput(page._id, '/operation/ac21', '/operation/ac21-elsewhere', {
          idempotencyKey: key,
          operationId: 'op-loser-2',
          requestFingerprint: 'fp-different',
        }),
      );
      expect(otherRequest.kind === 'lost' && otherRequest.resolution.kind).toBe('fingerprint-mismatch');

      expect(await PageHistoryOperation.countDocuments({ idempotencyKey: key })).toBe(1);
    });
  });

  describe('AC-22: the insert writes the command input in full', () => {
    test('every durable field is present on the raw document, not defaulted', async () => {
      const page = await createReadyPage('/operation/ac22');
      const input = createInput(page._id, '/operation/ac22', '/operation/ac22-moved', { createRedirect: true });
      await createPageHistoryOperation(crowi, input);

      const raw = await PageHistoryOperation.collection.findOne({ operationId: input.operationId });
      expect(raw.page).toEqual(page._id);
      expect(raw.fromPath).toBe('/operation/ac22');
      expect(raw.toPath).toBe('/operation/ac22-moved');
      expect(raw.fromStatus).toBe(STATUS_PUBLISHED);
      expect(raw.fromStatusPresent).toBe(true);
      expect(raw.toStatus).toBe(STATUS_PUBLISHED);
      expect(raw.createRedirect).toBe(true);
      expect(raw.source).toBe('web');
    });
  });

  describe('AC-31: completing an operation starts its retention clock', () => {
    test('result and expiresAt are written together', async () => {
      const page = await createReadyPage('/operation/ac31');
      const input = createInput(page._id, '/operation/ac31', '/operation/ac31-moved');
      await createPageHistoryOperation(crowi, input);

      await completeOperation(crowi, input.operationId, { status: 'succeeded' });

      const raw = await PageHistoryOperation.collection.findOne({ operationId: input.operationId });
      expect(raw.result.status).toBe('succeeded');
      // In flight the record must not expire out from under its own execution,
      // so the TTL only starts once there is a terminal answer to retain.
      expect(raw.expiresAt.getTime()).toBeGreaterThan(raw.result.completedAt.getTime());
    });

    test('a failed result keeps the code and message a replay will answer with', async () => {
      const page = await createReadyPage('/operation/ac31-failed');
      const input = createInput(page._id, '/operation/ac31-failed', '/operation/ac31-failed-moved');
      await createPageHistoryOperation(crowi, input);

      await completeOperation(crowi, input.operationId, {
        status: 'failed',
        code: 'PAGE_TRANSITION_INCOMPLETE',
        message: 'stopped mid-move',
      });

      const resolution = await resolvePageHistoryOperation(crowi, input, input.requestFingerprint);
      expect(resolution.kind).toBe('settled');
      expect(resolution.kind === 'settled' && resolution.operation.result?.code).toBe('PAGE_TRANSITION_INCOMPLETE');
      expect(resolution.kind === 'settled' && resolution.operation.result?.message).toBe('stopped mid-move');
    });

    test('concurrent settlers cannot overwrite the terminal result that won', async () => {
      const page = await createReadyPage('/operation/terminal-race');
      const input = createInput(page._id, '/operation/terminal-race', '/operation/terminal-race-moved');
      await createPageHistoryOperation(crowi, input);

      const [first, second] = await Promise.all([
        completeOperation(crowi, input.operationId, { status: 'failed' }),
        completeOperation(crowi, input.operationId, { status: 'succeeded' }),
      ]);

      expect(first.result?.status).toBe(second.result?.status);
      expect((await PageHistoryOperation.findOne({ operationId: input.operationId }).lean()).result.status).toBe(first.result?.status);
    });
  });

  describe('AC-17b/AC-19b/AC-24: the sweep settles what it can classify', () => {
    test('a landed move is completed only after its event row exists', async () => {
      const page = await createReadyPage('/operation/ac17b');
      // The page already sits at the destination with no transition held.
      const input = createInput(page._id, '/operation/ac17b-from', '/operation/ac17b');
      await createPageHistoryOperation(crowi, input);

      const withoutEvidence = await resumeStrandedTransitions(crowi);

      expect(withoutEvidence.reports).toContainEqual(
        expect.objectContaining({ operationId: input.operationId, action: 'blocked', reason: 'completion-evidence-missing' }),
      );
      expect(await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).toMatchObject({ result: null });

      await recordRenameEvidence(page._id, input.operationId, input.fromPath, input.toPath);
      const result = await resumeStrandedTransitions(crowi);

      expect(result.reports).toContainEqual(
        expect.objectContaining({ operationId: input.operationId, action: 'completed', reason: 'completion-evidence-found' }),
      );
      const raw = await PageHistoryOperation.collection.findOne({ operationId: input.operationId });
      expect(raw.result.status).toBe('succeeded');
    });

    test('a vanished page is completed as moot (AC-19b)', async () => {
      const page = await createReadyPage('/operation/ac19b');
      const input = createInput(page._id, '/operation/ac19b', '/operation/ac19b-moved');
      await createPageHistoryOperation(crowi, input);
      await Page.collection.deleteOne({ _id: page._id });

      const result = await resumeStrandedTransitions(crowi);

      expect(result.reports).toContainEqual(expect.objectContaining({ operationId: input.operationId, action: 'completed', reason: 'page-deleted' }));
      const raw = await PageHistoryOperation.collection.findOne({ operationId: input.operationId });
      expect(raw.result.status).toBe('moot');
    });

    test('AC-24: an operation that never entered is terminated as failed', async () => {
      const page = await createReadyPage('/operation/ac24');
      // The page is still at the source and holds no transition.
      const input = createInput(page._id, '/operation/ac24', '/operation/ac24-moved');
      await createPageHistoryOperation(crowi, input);

      const result = await resumeStrandedTransitions(crowi, { minAgeMs: 0 });

      expect(result.reports).toContainEqual(expect.objectContaining({ operationId: input.operationId, action: 'completed', reason: 'abandoned-before-entry' }));
      const raw = await PageHistoryOperation.collection.findOne({ operationId: input.operationId });
      expect(raw.result.status).toBe('failed');
      expect(raw.result.code).toBe('PAGE_TRANSITION_INCOMPLETE');
    });

    test('AC-32: a not-entered operation is failed only after the grace window', async () => {
      const page = await createReadyPage('/operation/ac32');
      const input = createInput(page._id, '/operation/ac32', '/operation/ac32-moved');
      await createPageHistoryOperation(crowi, input);

      const recent = await resumeStrandedTransitions(crowi, { minAgeMs: 600_000 });

      expect(recent.reports).toContainEqual(expect.objectContaining({ operationId: input.operationId, action: 'blocked', reason: 'grace-window-active' }));
      expect(await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).toMatchObject({ result: null });

      await PageHistoryOperation.updateOne({ operationId: input.operationId }, { $set: { createdAt: new Date(Date.now() - 700_000) } });
      await resumeStrandedTransitions(crowi, { minAgeMs: 600_000 });

      expect((await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).result.status).toBe('failed');
    });

    test('AC-33: a later event row heals a stale failed result to succeeded', async () => {
      const page = await createReadyPage('/operation/ac33');
      const input = createInput(page._id, '/operation/ac33-from', '/operation/ac33');
      await createPageHistoryOperation(crowi, input);
      await completeOperation(crowi, input.operationId, { status: 'failed', code: 'PAGE_TRANSITION_INCOMPLETE', message: 'stale' });
      await recordRenameEvidence(page._id, input.operationId, input.fromPath, input.toPath);

      const result = await resumeStrandedTransitions(crowi, { minAgeMs: 0 });

      expect(result.reports).toContainEqual(
        expect.objectContaining({ operationId: input.operationId, action: 'completed', reason: 'stale-failure-corrected' }),
      );
      expect((await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).result.status).toBe('succeeded');
    });
  });

  describe('AC-3: the fingerprint comparison is unaffected by the primary-read fix', () => {
    test('resolvePageHistoryOperation keeps returning fingerprint-mismatch for a different request under the same key', async () => {
      const page = await createReadyPage('/operation/ac3-fingerprint');
      const input = createInput(page._id, '/operation/ac3-fingerprint', '/operation/ac3-fingerprint-moved');
      await createPageHistoryOperation(crowi, input);

      const resolution = await resolvePageHistoryOperation(crowi, input, 'a-completely-different-fingerprint');

      expect(resolution.kind).toBe('fingerprint-mismatch');
      expect(resolution.kind === 'fingerprint-mismatch' && resolution.operation.operationId).toBe(input.operationId);

      // A repeated call (simulating a retry) must not eventually see a
      // stale/miss result and let a different request slip through under
      // the same key — the comparison is stateless, not a one-shot gate.
      const again = await resolvePageHistoryOperation(crowi, input, 'a-completely-different-fingerprint');
      expect(again.kind).toBe('fingerprint-mismatch');
    });
  });

  describe('AC-25/AC-34: what the sweep refuses to touch', () => {
    test('a page-less operation is reported and left unsettled when no inspector claims it', async () => {
      const input: CreateOperationInput = {
        actor: user._id,
        command: 'subtree_rename',
        idempotencyKey: validKey(),
        operationId: 'op-page-less-root',
        requestFingerprint: 'fp-page-less-root',
        memberPageIds: [],
        groupOperationId: 'group-page-less-root',
      };
      await createPageHistoryOperation(crowi, input);

      const result = await resumeStrandedTransitions(crowi);

      expect(result.reports).toContainEqual({
        operationId: input.operationId,
        pageId: null,
        path: null,
        action: 'blocked',
        reason: 'no-resumer-registered',
      });
      expect(await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).toMatchObject({ result: null });
    });

    test('AC-34: a held transition with no resumer wired in is reported, not rewritten', async () => {
      const page = await createReadyPage('/operation/ac34');
      const input = createInput(page._id, '/operation/ac34', '/operation/ac34-moved');
      await createPageHistoryOperation(crowi, input);
      await enterTransition(crowi, transitionInput(page._id, input.operationId, '/operation/ac34', '/operation/ac34-moved'));
      const before = await Page.collection.findOne({ _id: page._id });

      const result = await resumeStrandedTransitions(crowi);

      expect(result.reports).toContainEqual(
        expect.objectContaining({
          operationId: input.operationId,
          pageId: String(page._id),
          path: '/operation/ac34-moved',
          action: 'blocked',
          reason: 'no-resumer-registered',
        }),
      );
      const after = await Page.collection.findOne({ _id: page._id });
      expect(after.path).toBe(before.path);
      expect(after.status).toBe(STATUS_RENAMING);
      expect(after.historyTransition.operationId).toBe(input.operationId);
      // Nothing terminal was written either — the operation is still open.
      expect(await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).toMatchObject({ result: null });
    });

    test('a held transition IS finished when a resumer is wired in', async () => {
      const page = await createReadyPage('/operation/ac34-wired');
      const input = createInput(page._id, '/operation/ac34-wired', '/operation/ac34-wired-moved');
      await createPageHistoryOperation(crowi, input);
      await enterTransition(crowi, transitionInput(page._id, input.operationId, '/operation/ac34-wired', '/operation/ac34-wired-moved'));

      const seen: string[] = [];
      const result = await resumeStrandedTransitions(crowi, {
        resumeCommand: async (operation) => {
          seen.push(operation.operationId);
          return 'resumed';
        },
      });

      expect(seen).toEqual([input.operationId]);
      expect(result.reports).toContainEqual(expect.objectContaining({ operationId: input.operationId, action: 'resumed' }));
    });

    test('AC-25: a page in an unrecognised state is reported with its identifiers and left alone', async () => {
      const page = await createReadyPage('/operation/ac25');
      // Neither the source nor the destination the operation recorded.
      const input = createInput(page._id, '/operation/ac25-from', '/operation/ac25-to');
      await createPageHistoryOperation(crowi, input);

      const result = await resumeStrandedTransitions(crowi);

      expect(result.reports).toContainEqual({
        operationId: input.operationId,
        pageId: String(page._id),
        path: '/operation/ac25',
        action: 'blocked',
        reason: 'unrecognised-page-state',
      });
      expect(await PageHistoryOperation.collection.findOne({ operationId: input.operationId })).toMatchObject({ result: null });
    });
  });

  describe('AC-28: the transition cursor is its own', () => {
    test('resumeAfterOperationId skips only what precedes it', async () => {
      const first = await createReadyPage('/operation/ac28-a');
      const second = await createReadyPage('/operation/ac28-b');
      const firstInput = createInput(first._id, '/operation/ac28-a-from', '/operation/ac28-a');
      const secondInput = createInput(second._id, '/operation/ac28-b-from', '/operation/ac28-b');
      await createPageHistoryOperation(crowi, firstInput);
      await createPageHistoryOperation(crowi, secondInput);

      const result = await resumeStrandedTransitions(crowi, { resumeAfterOperationId: firstInput.operationId });

      expect(result.scannedOperations).toBe(1);
      expect(result.reports.map((r) => r.operationId)).toEqual([secondInput.operationId]);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 J: the page-history records of a joint path operation are its children
// ---------------------------------------------------------------------------------------------

describe('joint path operations: parent first, fixed children, parent-only termination (RFC-0026 J) — AC-4', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const joint = require('src/service/page-access/joint-hierarchy') as typeof import('src/service/page-access/joint-hierarchy');
  const subtree = require('./commands/subtree-rename') as typeof import('./commands/subtree-rename');
  const operationModule = require('./operation') as typeof import('./operation');
  const adminOperations = require('src/service/page-access/admin-operations') as typeof import('src/service/page-access/admin-operations');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { clearCollections, collectionOf, makeUser } = fixtures;
  const { armOff, armOn, randomTag, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };
  const parentOf = async () => collectionOf('authorizationoperations').findOne({ command: 'pages.hierarchy.rename' });
  const expireLeases = () => collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });

  /** The shared dispatcher whose invalidation port fails while `down` is set. */
  let down = false;
  const realDispatcher = adminOperations.createAdminAuthorizationDispatcher;
  const flakyDispatcher = () =>
    realDispatcher(crowi, {
      invalidationPublisher: async () => {
        if (down) throw new Error('invalidation down');
      },
    });

  beforeEach(async () => {
    alice = await makeUser(crowi);
    down = false;
    await clearCollections('pagehistoryoperations');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations', 'pagehistoryevents', 'pointeroperationgates' as never);
  });

  it('creates the parent first; a stop before the child leaves the same child to be created once by the resend', async () => {
    const tag = randomTag();
    const page = await readyPage(`/jo-${tag}/a`, alice);
    await armOn('legacy');
    const create = jest.spyOn(operationModule, 'createSealedJointChildOperations').mockRejectedValueOnce(new Error('stopped before the child'));
    const key = hierarchy.hierarchyKey();
    await expect(runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/jo-${tag}/b`, idempotencyKey: key })).rejects.toThrow(
      'stopped before the child',
    );
    const parent = await parentOf();
    expect(parent).toMatchObject({ state: 'pending' });
    expect(await collectionOf('pagehistoryoperations').countDocuments({ parentAuthorizationOperationId: { $exists: true } })).toBe(0);
    create.mockRestore();

    await expireLeases();
    const resent = await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/jo-${tag}/b`, idempotencyKey: key });
    expect(resent.kind).toBe('completed');
    const children = await collectionOf('pagehistoryoperations')
      .find({ parentAuthorizationOperationId: { $exists: true } })
      .toArray();
    expect(children).toHaveLength(1);
    const identity = joint.jointChildIdentity(parent?._id as Types.ObjectId, 'rename', page._id);
    expect(children[0]).toMatchObject({
      command: 'hierarchy_rename',
      operationId: identity.operationId,
      idempotencyKey: identity.idempotencyKey,
      parentAuthorizationOperationId: parent?._id,
    });
    expect(identity.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('files the event under the child id, keeps the child out of every public lookup, and never lets the generic path end it', async () => {
    const tag = randomTag();
    const page = await readyPage(`/jo-${tag}/a`, alice);
    await armOn('legacy');
    expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/jo-${tag}/b` })).kind).toBe('completed');
    const child = await PageHistoryOperationModel().findOne({ command: 'hierarchy_rename' });
    const event = await collectionOf('pagehistoryevents').findOne({ page: page._id, kind: 'page_renamed' });
    expect(event).toMatchObject({ operationId: child?.operationId });
    // A public lookup by the child's own scope and key finds nothing: only its parent answers for it.
    expect(
      await resolvePageHistoryOperation(
        crowi,
        { actor: child?.actor ?? null, command: 'hierarchy_rename', idempotencyKey: child?.idempotencyKey as string },
        child?.requestFingerprint as string,
      ),
    ).toEqual({ kind: 'miss' });
    // The generic terminal write does not touch a joint child.
    const before = await PageHistoryOperationModel().findById(child?._id).lean();
    await completeOperation(crowi, child?.operationId as string, { status: 'moot' });
    expect(await PageHistoryOperationModel().findById(child?._id).lean()).toMatchObject({ result: before?.result });
  });

  it('files every member of a subtree move under the history root fixed group id, which is its evidence', async () => {
    const tag = randomTag();
    const top = await readyPage(`/jo-${tag}/top`, alice);
    await readyPage(`/jo-${tag}/top/x`, alice);
    await armOn('legacy');
    expect(
      (await runHierarchyCommand({ command: 'subtree-rename', actor: alice, pageId: top._id, newPath: `/jo-${tag}/moved`, includeDescendants: true })).kind,
    ).toBe('completed');
    const parent = await collectionOf('authorizationoperations').findOne({ command: 'pages.hierarchy.subtree-rename' });
    const root = await PageHistoryOperationModel().findOne({ command: 'hierarchy_subtree_rename' });
    expect(root?.groupOperationId).toBe(subtree.jointSubtreeGroupOperationId(parent?._id as Types.ObjectId));
    const members = await PageHistoryOperationModel().find({ command: 'hierarchy_subtree_rename_member' });
    expect(members).toHaveLength(2);
    for (const member of members) {
      expect(member.parentHistoryOperationId?.equals(root?._id as Types.ObjectId)).toBe(true);
      expect(await collectionOf('pagehistoryevents').findOne({ page: member.page, operationId: root?.groupOperationId })).not.toBeNull();
      expect(await operationModule.hasOperationCompletionEvidence(crowi, member)).toBe(true);
    }
    // The root's own result comes only with its members': the finalizer ends them together.
    expect(root?.result?.status).toBe('succeeded');
    expect(members.map((member) => member.result?.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('starts no retention while the parent is unfinished, and 30 days from its end once it is terminal', async () => {
    const tag = randomTag();
    const page = await readyPage(`/jo-${tag}/a`, alice);
    await armOn('legacy');
    down = true;
    const key = hierarchy.hierarchyKey();
    const first = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      newPath: `/jo-${tag}/b`,
      idempotencyKey: key,
      dispatcher: flakyDispatcher(),
    });
    expect(first.kind).toBe('pending');
    // The move landed and the child's evidence holds, but the parent is not terminal: no retention yet.
    const child = await PageHistoryOperationModel().findOne({ command: 'hierarchy_rename' }).lean();
    expect(child).toMatchObject({ expiresAt: null });

    down = false;
    await expireLeases();
    const resumed = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      newPath: `/jo-${tag}/b`,
      idempotencyKey: key,
      dispatcher: flakyDispatcher(),
    });
    expect(resumed.kind).toBe('completed');
    const parent = await parentOf();
    const settled = await PageHistoryOperationModel().findOne({ command: 'hierarchy_rename' }).lean();
    expect(settled?.result?.status).toBe('succeeded');
    const finished = (parent?.finishedAt as Date).getTime();
    expect((settled?.expiresAt as Date).getTime()).toBe(finished + 30 * 24 * 60 * 60 * 1000);
  });

  it('settles the retention left unset when the stop fell between the parent end and the children', async () => {
    const tag = randomTag();
    const page = await readyPage(`/jo-${tag}/a`, alice);
    await armOn('legacy');
    const retention = jest.spyOn(operationModule, 'startJointChildRetention').mockRejectedValueOnce(new Error('stopped before retention'));
    await expect(runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/jo-${tag}/b` })).rejects.toThrow(
      'stopped before retention',
    );
    retention.mockRestore();
    expect(await parentOf()).toMatchObject({ state: 'succeeded' });
    expect(await PageHistoryOperationModel().findOne({ command: 'hierarchy_rename' }).lean()).toMatchObject({ expiresAt: null });
    // The repair hands the child to its terminal parent, which starts the retention.
    const report = await resumeStrandedTransitions(crowi, {
      minAgeMs: 0,
      resumeJointChild: (operation) => joint.resumeJointHierarchyChild(crowi, operation, realDispatcher(crowi)),
    });
    expect(report.reports).toEqual([expect.objectContaining({ action: 'completed', reason: 'joint-parent-succeeded' })]);
    expect((await PageHistoryOperationModel().findOne({ command: 'hierarchy_rename' }).lean())?.expiresAt).toBeInstanceOf(Date);
  });

  function PageHistoryOperationModel() {
    return crowi.model('PageHistoryOperation');
  }
});

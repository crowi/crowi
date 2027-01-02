import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { type PageDocument, type PageModel, STATUS_PUBLISHED, STATUS_RENAMING } from 'src/models/page';
import type { PageHistoryEventModel } from 'src/models/page-history-event';
import type { PageHistoryOperationModel } from 'src/models/page-history-operation';
import type { RevisionModel } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import * as contentSequenceModule from 'src/service/page-history/content-sequence';
import * as materializeModule from 'src/service/page-history/materialize';
import { hasOperationCompletionEvidence } from 'src/service/page-history/operation';
import { readPageHistory } from 'src/service/page-history/read';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import { RENAME_TREE_CONCURRENCY } from 'src/util/map-with-concurrency';
import { runPageHistoryRepair } from 'src/util/page-history-repair';
import * as searchIndex from 'src/util/page-search-index';
import { deriveMemberKey, resumeSubtreeMemberCommand, settleSubtreeRootAfterMember, subtreeRenameCommand } from './subtree-rename';

describe('service/page-history/commands/subtree-rename (RFC-0021 Phase 2c-2b)', () => {
  let Page: PageModel;
  let Revision: RevisionModel;
  let PageHistoryEvent: PageHistoryEventModel;
  let PageHistoryOperation: PageHistoryOperationModel;
  let user: UserDocument;
  let otherUser: UserDocument;
  let sequence = 0;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');
    PageHistoryOperation = crowi.model('PageHistoryOperation');
    [user, otherUser] = await Fixture.generate('User', [
      { name: 'Subtree Rename Tester', username: 'subtree-rename-tester', email: 'subtree-rename-tester@example.com' },
      { name: 'Subtree Rename Other', username: 'subtree-rename-other', email: 'subtree-rename-other@example.com' },
    ]);
  });

  beforeEach(async () => {
    await Promise.all([PageHistoryEvent.deleteMany({}), PageHistoryOperation.deleteMany({})]);
  });

  const nextKey = () => `subtree-key-${String(sequence++).padStart(6, '0')}-abcdef`;

  async function createReadyPage(path: string): Promise<PageDocument> {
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
    return (await Page.findById(page._id)) as PageDocument;
  }

  /**
   * An untracked page that DOES carry a revision pointer, built via raw
   * writes so the promotion step under test is the only writer that ever
   * touches `historyTracking`/`historySequence` — going through
   * `Page.pushRevision` (like `createReadyPage` above) would promote it
   * before the test even starts.
   */
  async function createUntrackedPageWithRevision(path: string, body = 'v0'): Promise<PageDocument> {
    const page = await createUntrackedPageWithoutRevision(path);
    const revision = await Revision.create({ page: page._id, path, body, format: 'markdown', author: user._id });
    await Page.updateOne({ _id: page._id }, { $set: { revision: revision._id } });
    return (await Page.findById(page._id)) as PageDocument;
  }

  /**
   * An untracked page with no revision pointer at all — the first of the
   * three non-promoting paths `commands/rename.ts:120`'s `freshRevision !=
   * null` check exists for. The shared raw-insert base for the sibling
   * fixtures above and below, which each add a revision on top of it.
   * `status` is written explicitly: the schema default only fills a
   * HYDRATED document's gap, but `enterTransition`'s CAS pins the literal
   * `status` value (`transition.ts:155`), so a raw doc missing it can never
   * enter a transition at all — unrelated to the promotion logic these
   * fixtures exist to isolate.
   */
  async function createUntrackedPageWithoutRevision(path: string): Promise<PageDocument> {
    const insertResult = await Page.collection.insertOne({
      path,
      status: STATUS_PUBLISHED,
      grant: Page.GRANT_PUBLIC,
      creator: user._id,
      lastUpdateUser: user._id,
      grantedUsers: [user._id],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return (await Page.findById(insertResult.insertedId)) as PageDocument;
  }

  /**
   * An untracked page whose revision pointer references a Revision missing
   * its own `page` field (orphan) — the second non-promoting path
   * (`commands/rename.ts:128`'s ownership check, `Revision.exists({_id,
   * page})`, never matches). A foreign-owned Revision fails the same check
   * the same way; orphan needs no second page to set it up.
   */
  async function createUntrackedPageWithOrphanRevision(path: string, body = 'v0'): Promise<PageDocument> {
    const page = await createUntrackedPageWithoutRevision(path);
    const revision = await Revision.create({ page: page._id, path, body, format: 'markdown', author: user._id });
    await Revision.updateOne({ _id: revision._id }, { $unset: { page: '' } });
    await Page.updateOne({ _id: page._id }, { $set: { revision: revision._id } });
    return (await Page.findById(page._id)) as PageDocument;
  }

  const run = (page: PageDocument, toPath: string, idempotencyKey = nextKey(), createRedirectPage = false) =>
    subtreeRenameCommand(crowi, {
      page,
      pageId: page._id,
      toPath,
      actor: user._id,
      user,
      source: 'web',
      idempotencyKey,
      requestFingerprint: `fingerprint-${String(page._id)}-${toPath}`,
      createRedirectPage,
    });

  async function createSealedSubtreeState(root: PageDocument, child: PageDocument, destination: string, key: string) {
    const childDestination = `${destination}${child.path.slice(root.path.length)}`;
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-${destination}`,
      memberPageIds: [root._id, child._id],
      groupOperationId: `group-${key}`,
    });
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename_member',
      idempotencyKey: deriveMemberKey(key, root._id),
      operationId: `root-member-${key}`,
      requestFingerprint: createMemberFingerprint(root._id, root.path, destination),
      page: root._id,
      fromPath: root.path,
      toPath: destination,
      fromStatus: root.status,
      fromStatusPresent: true,
      toStatus: root.status,
      createRedirect: false,
      source: 'web',
      result: { status: 'succeeded', completedAt: new Date() },
    });
    const childMember = await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename_member',
      idempotencyKey: deriveMemberKey(key, child._id),
      operationId: `child-member-${key}`,
      requestFingerprint: createMemberFingerprint(child._id, child.path, childDestination),
      page: child._id,
      fromPath: child.path,
      toPath: childDestination,
      fromStatus: child.status,
      fromStatusPresent: true,
      toStatus: child.status,
      createRedirect: false,
      source: 'web',
    });
    await Page.updateOne({ _id: root._id }, { $set: { path: destination } });
    return { childDestination, childMember };
  }

  test('deriveMemberKey is deterministic, page-specific, and valid as an idempotency key', () => {
    const pageA = new Types.ObjectId('64b000000000000000000001');
    const pageB = new Types.ObjectId('64b000000000000000000002');

    expect(deriveMemberKey('abcdefghijklmnop', pageA)).toBe(deriveMemberKey('abcdefghijklmnop', pageA));
    expect(deriveMemberKey('abcdefghijklmnop', pageA)).not.toBe(deriveMemberKey('abcdefghijklmnop', pageB));
    expect(deriveMemberKey('abcdefghijklmnop', pageA)).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
  });

  test('AC-16: subtreeRenameCommand never runs more than the legacy limit concurrently', async () => {
    const root = await createReadyPage('/subtree/concurrency-limit');
    const members = [root];
    for (let index = 0; index < RENAME_TREE_CONCURRENCY + 2; index += 1) {
      members.push(await createReadyPage(`/subtree/concurrency-limit/child-${index}`));
    }
    let active = 0;
    let maximum = 0;
    let reachedLimit: (() => void) | undefined;
    const atLimit = new Promise<void>((resolve) => {
      reachedLimit = resolve;
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updateRevisionListByPath = Revision.updateRevisionListByPath.bind(Revision);
    const revisionSpy = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementation(async (path, updateData) => {
      active += 1;
      maximum = Math.max(maximum, active);
      if (active === RENAME_TREE_CONCURRENCY) reachedLimit?.();
      await gate;
      try {
        return await updateRevisionListByPath(path, updateData);
      } finally {
        active -= 1;
      }
    });

    const running = subtreeRenameCommand(crowi, {
      page: root,
      pageId: root._id,
      memberPages: members,
      toPath: '/subtree/concurrency-limit-moved',
      actor: user._id,
      user,
      source: 'web',
      idempotencyKey: nextKey(),
      requestFingerprint: `fingerprint-${String(root._id)}-concurrency-limit`,
      createRedirectPage: false,
    });
    await atLimit;

    expect(maximum).toBe(RENAME_TREE_CONCURRENCY);
    release?.();
    await expect(running).resolves.toMatchObject({ status: 'completed', failures: [] });
    revisionSpy.mockRestore();
  });

  test('keeps the subtree members’ stored yjsState when it moves them', async () => {
    const root = await createReadyPage('/subtree/yjs');
    const child = await createReadyPage('/subtree/yjs/child');
    await Page.updateOne({ _id: child._id }, { $set: { yjsState: Buffer.from('child-yjs') } });
    const listed: PageDocument[] = [];
    const findListByStartWith = Page.findListByStartWith.bind(Page);
    const spy = jest.spyOn(Page, 'findListByStartWith').mockImplementation(async (...args) => {
      const pages = await findListByStartWith(...args);
      listed.push(...pages);
      return pages;
    });
    try {
      await expect(run(root, '/subtree/yjs-moved')).resolves.toMatchObject({ status: 'completed' });
    } finally {
      spy.mockRestore();
    }
    expect(listed.some((page) => String(page._id) === String(child._id))).toBe(true);
    const moved = await Page.findById(child._id).select('+yjsState');
    expect(moved?.path).toBe('/subtree/yjs-moved/child');
    expect(moved?.yjsState?.toString()).toBe('child-yjs');
  });

  test('moves every sealed member through ordinary rename records while grouping subtree events', async () => {
    const root = await createReadyPage('/subtree/ac1');
    const child = await createReadyPage('/subtree/ac1/child');
    const grandchild = await createReadyPage('/subtree/ac1/child/grandchild');

    const outcome = await run(root, '/subtree/moved');

    expect(outcome.status).toBe('completed');
    expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: '/subtree/moved' });
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: '/subtree/moved/child' });
    expect(await Page.findById(grandchild._id).lean()).toMatchObject({ path: '/subtree/moved/child/grandchild' });

    // The member listing reads revisions without their body; the stored bodies must be untouched.
    for (const member of [root, child, grandchild]) {
      const stored = await Page.findById(member._id).lean();
      expect(await Revision.findById(stored.revision).lean()).toMatchObject({ body: 'body' });
    }

    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename' }).lean();
    expect(rootOperation.memberPageIds.map(String).sort()).toEqual([root._id, child._id, grandchild._id].map(String).sort());
    expect(rootOperation.groupOperationId).toEqual(expect.any(String));
    expect(rootOperation).not.toHaveProperty('page');
    expect(rootOperation).not.toHaveProperty('fromPath');
    expect(rootOperation).not.toHaveProperty('toPath');
    expect(rootOperation.result.status).toBe('succeeded');

    const members = await PageHistoryOperation.find({ command: 'subtree_rename_member' }).lean();
    expect(members).toHaveLength(3);
    expect(members.every((member) => member.page && member.fromPath && member.toPath && member.source === 'web')).toBe(true);
    expect(new Set(members.map((member) => member.operationId)).size).toBe(3);

    const events = await PageHistoryEvent.find({ kind: 'page_renamed', page: { $in: [root._id, child._id, grandchild._id] } }).lean();
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.payload.subtree === true)).toBe(true);
    expect(new Set(events.map((event) => event.operationId))).toEqual(new Set([rootOperation.groupOperationId]));
  });

  test('AC-28: a member transition conflict is transient and leaves its member and root unsettled', async () => {
    const root = await createReadyPage('/subtree/partial');
    const blocked = await createReadyPage('/subtree/partial/blocked');
    const sibling = await createReadyPage('/subtree/partial/sibling');
    await Page.updateOne({ _id: blocked._id }, { $set: { historyTransition: { operationId: 'another-operation', kind: 'rename' } } });

    const outcome = await run(root, '/subtree/partial-moved');

    expect(outcome.status).toBe('completed');
    expect(outcome.status === 'completed' && outcome.successes.map((page) => String(page._id)).sort()).toEqual([root._id, sibling._id].map(String).sort());
    expect(outcome.status === 'completed' && outcome.failures).toEqual([
      { oldPath: '/subtree/partial/blocked', error: 'Failed to update page (/subtree/partial/blocked).' },
    ]);
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: blocked._id }).lean()).result).toBeNull();
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename' }).lean()).result).toBeNull();
  });

  describe('M-1の初回memberにmarked descendantを含めtransition相互排他でmember failure、sealed replay非走査、read専用不正evidence条件で集合を狭めない', () => {
    describe('M-1: the first member enumeration keeps marked and read-malformed descendants, and a marked one fails its member', () => {
      test('M-1の初回memberにmarked descendantを含めtransition相互排他でmember failure、sealed replay非走査、read専用不正evidence条件で集合を狭めない', async () => {
        const root = await createReadyPage('/subtree/m1');
        const marked = await createReadyPage('/subtree/m1/marked');
        const creatorless = await createReadyPage('/subtree/m1/creatorless');
        const sibling = await createReadyPage('/subtree/m1/sibling');
        await Page.collection.updateOne(
          { _id: marked._id },
          { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } } },
        );
        // Creator-less but still granted to the mover under the legacy rule: the read-level evidence conditions must
        // not narrow the member set.
        await Page.collection.updateOne(
          { _id: creatorless._id },
          { $set: { grant: Page.GRANT_RESTRICTED, grantedUsers: [user._id] }, $unset: { creator: '' } },
        );

        const outcome = await run(root, '/subtree/m1-moved');

        const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename' }).lean();
        expect(rootOperation.memberPageIds.map(String).sort()).toEqual([root._id, marked._id, creatorless._id, sibling._id].map(String).sort());
        expect(outcome.status).toBe('completed');
        expect(outcome.status === 'completed' && outcome.failures).toEqual([
          { oldPath: '/subtree/m1/marked', error: 'Failed to update page (/subtree/m1/marked).' },
        ]);
        expect(await Page.findById(marked._id).lean()).toMatchObject({ path: '/subtree/m1/marked' });
        expect(await Page.findById(creatorless._id).lean()).toMatchObject({ path: '/subtree/m1-moved/creatorless' });
      });
    });

    describe('re-enters a result-null root from its seal without scanning again', () => {
      test('M-1の初回memberにmarked descendantを含めtransition相互排他でmember failure、sealed replay非走査、read専用不正evidence条件で集合を狭めない', async () => {
        const root = await createReadyPage('/subtree/reentry');
        await createReadyPage('/subtree/reentry/child');
        const key = nextKey();
        const first = await run(root, '/subtree/reentry-moved', key);
        expect(first.status).toBe('completed');

        const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });
        await PageHistoryOperation.updateOne({ _id: rootOperation._id }, { $set: { result: null, expiresAt: null } });
        const scanSpy = jest.spyOn(Page, 'findListByStartWith');
        const replay = await run(await Page.findById(root._id), '/subtree/reentry-moved', key);
        const scanCalls = scanSpy.mock.calls.length;
        scanSpy.mockRestore();

        expect(replay.status).toBe('completed');
        expect(scanCalls).toBe(0);
        expect(await PageHistoryEvent.countDocuments({ operationId: rootOperation.groupOperationId })).toBe(2);
        expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result.status).toBe('succeeded');
      });
    });
  });

  test('AC-20: a replay continues from a root sealed before any member record was created', async () => {
    const root = await createReadyPage('/subtree/root-only-crash');
    const child = await createReadyPage('/subtree/root-only-crash/child');
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-/subtree/root-only-moved`,
      memberPageIds: [root._id, child._id],
      groupOperationId: `group-${key}`,
    });
    const scanSpy = jest.spyOn(Page, 'findListByStartWith');

    const outcome = await run(root, '/subtree/root-only-moved', key);

    expect(outcome.status).toBe('completed');
    expect(scanSpy).not.toHaveBeenCalled();
    scanSpy.mockRestore();
    expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename_member' })).toBe(2);
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: '/subtree/root-only-moved/child' });
  });

  test('AC-31: a page deleted after the seal settles its member moot', async () => {
    const root = await createReadyPage('/subtree/sealed-missing');
    const missing = await createReadyPage('/subtree/sealed-missing/gone');
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-/subtree/sealed-missing-moved`,
      memberPageIds: [root._id, missing._id],
      groupOperationId: `group-${key}`,
    });
    await Page.deleteOne({ _id: missing._id });

    const outcome = await run(root, '/subtree/sealed-missing-moved', key);

    expect(outcome.status).toBe('completed');
    expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename_member' })).toBe(2);
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: missing._id }).lean())?.result?.status).toBe('moot');
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
  });

  test('a replay of an unsettled member does not unlink a redirect created after its first delivery', async () => {
    const root = await createReadyPage('/subtree/unlink-replay');
    const destination = '/subtree/unlink-replay-moved';
    const redirect = await Page.create({
      path: destination,
      creator: user._id,
      lastUpdateUser: user._id,
      redirectTo: '/elsewhere',
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-${destination}`,
      memberPageIds: [root._id],
      groupOperationId: `group-${key}`,
    });
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename_member',
      idempotencyKey: deriveMemberKey(key, root._id),
      operationId: `member-${key}`,
      requestFingerprint: createMemberFingerprint(root._id, root.path, destination),
      page: root._id,
      fromPath: root.path,
      toPath: destination,
      fromStatus: root.status,
      fromStatusPresent: true,
      toStatus: root.status,
      createRedirect: false,
      source: 'web',
    });
    const member = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id });

    const outcome = await run(root, destination, key);

    expect(outcome.status).toBe('completed');
    expect(await Page.findById(redirect._id)).not.toBeNull();
    expect((await PageHistoryOperation.findById(member._id).lean())?.result).toBeNull();
  });

  test('AC-29: a losing delivery cannot settle the member while the creator is still working', async () => {
    const root = await createReadyPage('/subtree/unlink-race');
    const destination = '/subtree/unlink-race-moved';
    const redirect = await Page.create({
      path: destination,
      creator: user._id,
      lastUpdateUser: user._id,
      redirectTo: '/elsewhere',
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
    const key = nextKey();
    let unlinkStarted: (() => void) | undefined;
    const atUnlink = new Promise<void>((resolve) => {
      unlinkStarted = resolve;
    });
    let releaseUnlink: (() => void) | undefined;
    const unlinkGate = new Promise<void>((resolve) => {
      releaseUnlink = resolve;
    });
    const originalUnlink = Page.prototype.unlink as (this: PageDocument, unlinkingUser: unknown) => Promise<void>;
    const unlinkSpy = jest.spyOn(Page.prototype, 'unlink').mockImplementation(async function (this: PageDocument, unlinkingUser: unknown) {
      if (this._id.equals(redirect._id)) {
        unlinkStarted?.();
        await unlinkGate;
      }
      return originalUnlink.call(this, unlinkingUser);
    });

    const creatorDelivery = run(root, destination, key);
    await atUnlink;
    const losingDelivery = await run(root, destination, key);
    const resultWhileCreatorPaused = (await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean()).result;
    releaseUnlink?.();
    const creatorOutcome = await creatorDelivery;
    unlinkSpy.mockRestore();
    const replay = await run(root, destination, key);

    expect(losingDelivery.status === 'completed' && losingDelivery.failures).toHaveLength(1);
    expect(resultWhileCreatorPaused).toBeNull();
    expect(creatorOutcome.status === 'completed' && creatorOutcome.failures).toEqual([]);
    expect(replay.status === 'completed' && replay.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: destination });
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean()).result.status).toBe('succeeded');
  });

  test('AC-22: concurrent deliveries of one key move each sealed page once', async () => {
    const root = await createReadyPage('/subtree/concurrent');
    const child = await createReadyPage('/subtree/concurrent/child');
    const key = nextKey();
    let firstAfterEnter: (() => void) | undefined;
    const afterEnterStarted = new Promise<void>((resolve) => {
      firstAfterEnter = resolve;
    });
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const updateRevisionListByPath = Revision.updateRevisionListByPath.bind(Revision);
    let calls = 0;
    const revisionSpy = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementation(async (path, updateData) => {
      calls += 1;
      if (calls === 1) {
        firstAfterEnter?.();
        await firstGate;
      }
      return updateRevisionListByPath(path, updateData);
    });

    const firstDelivery = run(root, '/subtree/concurrent-moved', key);
    await afterEnterStarted;
    const secondDelivery = run(root, '/subtree/concurrent-moved', key);
    const secondOutcome = await secondDelivery;
    releaseFirst?.();
    const outcomes = [await firstDelivery, secondOutcome];
    revisionSpy.mockRestore();

    expect(outcomes.every((outcome) => outcome.status === 'completed')).toBe(true);
    expect(outcomes.every((outcome) => outcome.status === 'completed' && outcome.failures.length === 0)).toBe(true);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: '/subtree/concurrent-moved' });
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: '/subtree/concurrent-moved/child' });
    expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename_member' })).toBe(2);
    expect(await PageHistoryEvent.countDocuments({ page: { $in: [root._id, child._id] }, kind: 'page_renamed' })).toBe(2);
    expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename_member', 'result.status': 'succeeded' })).toBe(2);
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean()).result.status).toBe('succeeded');
  });

  test('a delivery landing between the exit CAS and the event materialize settles the member from the staged outbox entry', async () => {
    const root = await createReadyPage('/subtree/outbox-window');
    const destination = '/subtree/outbox-window-moved';
    const key = nextKey();
    const materialize = materializeModule.materializePendingEntry;
    let calls = 0;
    let reachedGate: (() => void) | undefined;
    const atGate = new Promise<void>((resolve) => {
      reachedGate = resolve;
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Hold only the exit-CAS winner's own materialize. Holding later calls
    // (the other delivery's drain-assist) would deadlock instead of
    // reproducing the window.
    const spy = jest.spyOn(materializeModule, 'materializePendingEntry').mockImplementation(async (crowiArg, pageIdArg) => {
      calls += 1;
      if (calls === 1) {
        reachedGate?.();
        await gate;
      }
      return materialize(crowiArg, pageIdArg);
    });

    const firstDelivery = run(root, destination, key);
    await atGate;
    // Inside the window: the move is durable (path moved, transition
    // released, event staged in the outbox) but no event row exists yet.
    const inWindow = await Page.findById(root._id).lean();
    expect(inWindow).toMatchObject({ path: destination, historyTransition: null });
    expect(inWindow?.pendingHistoryEntry?.type).toBe('page_event');
    expect(await PageHistoryEvent.countDocuments({ page: root._id, kind: 'page_renamed' })).toBe(0);

    const secondOutcome = await run(root, destination, key);
    release?.();
    const firstOutcome = await firstDelivery;
    spy.mockRestore();

    expect(firstOutcome.status === 'completed' && firstOutcome.failures).toEqual([]);
    expect(secondOutcome.status === 'completed' && secondOutcome.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: destination });
    expect(await PageHistoryEvent.countDocuments({ page: root._id, kind: 'page_renamed' })).toBe(1);
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean())?.result?.status).toBe('succeeded');
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
  });

  test('a member whose event materialize threw after the exit CAS is still settled from the staged outbox entry', async () => {
    const root = await createReadyPage('/subtree/materialize-throws');
    const destination = '/subtree/materialize-throws-moved';
    const key = nextKey();
    const spy = jest.spyOn(materializeModule, 'materializePendingEntry').mockRejectedValueOnce(new Error('transient materialize failure'));
    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(root, destination, key);
    } finally {
      spy.mockRestore();
    }

    expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
    const moved = await Page.findById(root._id).lean();
    expect(moved).toMatchObject({ path: destination });
    expect(moved?.pendingHistoryEntry ?? null).toBeNull();
    expect(await PageHistoryEvent.countDocuments({ page: root._id, kind: 'page_renamed' })).toBe(1);
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean())?.result?.status).toBe('succeeded');
  });

  test('AC-1: a stale member-operation miss for the root member does not derive a moved-to-moved path pair', async () => {
    const root = await createReadyPage('/subtree/root-race');
    const destination = '/subtree/root-race-moved';
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-${destination}`,
      memberPageIds: [root._id],
      groupOperationId: `group-${key}`,
    });
    const memberKey = deriveMemberKey(key, root._id);

    let matchingCalls = 0;
    let bPaused: (() => void) | undefined;
    const bPausedPromise = new Promise<void>((resolve) => {
      bPaused = resolve;
    });
    let releaseB: (() => void) | undefined;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const findOne = PageHistoryOperation.findOne.bind(PageHistoryOperation);
    const findOneSpy = jest.spyOn(PageHistoryOperation, 'findOne').mockImplementation((filter, projection, options) => {
      const query = findOne(filter, projection, options);
      const f = filter as { idempotencyKey?: string };
      if (f?.idempotencyKey === memberKey) {
        matchingCalls += 1;
        // Call #1 is `existingRootMember`'s own pre-read (it shares this
        // filter because the root is itself a member); call #2 is the
        // fan-out loop's member-operation read — the exact site under test.
        // Pausing right after it resolves null reproduces "delivery B saw a
        // miss just before delivery A created the row" deterministically.
        if (matchingCalls === 2) {
          const exec = query.exec.bind(query);
          query.exec = (async () => {
            const value = await exec();
            bPaused?.();
            await bGate;
            return value;
          }) as typeof query.exec;
        }
      }
      return query;
    });

    let deliveryBOutcome: Awaited<ReturnType<typeof run>>;
    try {
      const deliveryBPromise = run(root, destination, key);
      await bPausedPromise;
      const deliveryAOutcome = await run(root, destination, key);
      releaseB?.();
      deliveryBOutcome = await deliveryBPromise;
      expect(deliveryAOutcome.status === 'completed' && deliveryAOutcome.failures).toEqual([]);
    } finally {
      findOneSpy.mockRestore();
    }

    expect(deliveryBOutcome.status === 'completed' && deliveryBOutcome.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: destination });
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean()).result?.status).toBe('succeeded');
  });

  test('AC-2: a stale member-operation miss for a child member does not derive a moved-to-moved path pair', async () => {
    const root = await createReadyPage('/subtree/child-race');
    const child = await createReadyPage('/subtree/child-race/child');
    const destination = '/subtree/child-race-moved';
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-${destination}`,
      memberPageIds: [root._id, child._id],
      groupOperationId: `group-${key}`,
    });
    // Seal the root member up front so its own (unrelated) fan-out race
    // cannot add noise — this test isolates the child member's race only.
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename_member',
      idempotencyKey: deriveMemberKey(key, root._id),
      operationId: `root-member-${key}`,
      requestFingerprint: createMemberFingerprint(root._id, root.path, destination),
      page: root._id,
      fromPath: root.path,
      toPath: destination,
      fromStatus: root.status,
      fromStatusPresent: true,
      toStatus: root.status,
      createRedirect: false,
      source: 'web',
      result: { status: 'succeeded', completedAt: new Date() },
    });
    await Page.updateOne({ _id: root._id }, { $set: { path: destination } });
    const childKey = deriveMemberKey(key, child._id);

    let matchingCalls = 0;
    let bPaused: (() => void) | undefined;
    const bPausedPromise = new Promise<void>((resolve) => {
      bPaused = resolve;
    });
    let releaseB: (() => void) | undefined;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const findOne = PageHistoryOperation.findOne.bind(PageHistoryOperation);
    const findOneSpy = jest.spyOn(PageHistoryOperation, 'findOne').mockImplementation((filter, projection, options) => {
      const query = findOne(filter, projection, options);
      const f = filter as { idempotencyKey?: string };
      if (f?.idempotencyKey === childKey) {
        matchingCalls += 1;
        // No `existingRootMember` collision for a non-root member, so the
        // fan-out loop's own read is call #1 here.
        if (matchingCalls === 1) {
          const exec = query.exec.bind(query);
          query.exec = (async () => {
            const value = await exec();
            bPaused?.();
            await bGate;
            return value;
          }) as typeof query.exec;
        }
      }
      return query;
    });

    let deliveryBOutcome: Awaited<ReturnType<typeof run>>;
    try {
      const deliveryBPromise = run(root, destination, key);
      await bPausedPromise;
      const deliveryAOutcome = await run(root, destination, key);
      releaseB?.();
      deliveryBOutcome = await deliveryBPromise;
      expect(deliveryAOutcome.status === 'completed' && deliveryAOutcome.failures).toEqual([]);
    } finally {
      findOneSpy.mockRestore();
    }

    expect(deliveryBOutcome.status === 'completed' && deliveryBOutcome.failures).toEqual([]);
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: `${destination}/child` });
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: child._id }).lean()).result?.status).toBe('succeeded');
  });

  test('AC-4: the member fan-out, root-member, and resolver lookups all read from primary', async () => {
    const root = await createReadyPage('/subtree/primary-read');
    await createReadyPage('/subtree/primary-read/child');
    const key = nextKey();

    let matchingFindOneCalls = 0;
    const readModes: unknown[] = [];
    const findOne = PageHistoryOperation.findOne.bind(PageHistoryOperation);
    const findOneSpy = jest.spyOn(PageHistoryOperation, 'findOne').mockImplementation((filter, projection, options) => {
      const query = findOne(filter, projection, options);
      const f = filter as { command?: string };
      if (f?.command === 'subtree_rename_member') {
        matchingFindOneCalls += 1;
        const originalRead = query.read.bind(query);
        query.read = ((mode: string, tags?: unknown[]) => {
          readModes.push(mode);
          return originalRead(mode, tags);
        }) as typeof query.read;
      }
      return query;
    });

    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(root, '/subtree/primary-read-moved', key);
    } finally {
      findOneSpy.mockRestore();
    }

    expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
    // 1 `existingRootMember` pre-read + (fan-out peek + resolver read) per
    // member (root, child) = 1 + 2*2.
    expect(matchingFindOneCalls).toBe(5);
    expect(readModes).toEqual(new Array(5).fill('primary'));
  });

  test('indexes every moved member under its new path when stubs are left, and not a member that could not move', async () => {
    const reindex = jest.spyOn(searchIndex, 'indexPageInSearchById').mockResolvedValue(undefined);
    try {
      const root = await createReadyPage('/subtree/reindex');
      const moved = await createReadyPage('/subtree/reindex/moved');
      const stuck = await createReadyPage('/subtree/reindex/stuck');
      await createReadyPage('/subtree/reindex-to/stuck');
      await run(root, '/subtree/reindex-to', nextKey(), true);
      const indexed = reindex.mock.calls.map(([, id]) => id);
      expect(indexed).toEqual(expect.arrayContaining([String(root._id), String(moved._id)]));
      expect(indexed).not.toContain(String(stuck._id));
    } finally {
      reindex.mockRestore();
    }
  });

  test('indexes a member the resumer finishes under its new path when a stub is left', async () => {
    const root = await createReadyPage('/subtree/reindex-resume');
    const child = await createReadyPage('/subtree/reindex-resume/child');
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, '/subtree/reindex-resumed', nextKey());
    // A delivery that stopped between the enter and exit CAS of a move that leaves a stub.
    await PageHistoryOperation.updateOne({ _id: childMember._id }, { $set: { createRedirect: true } });
    await Page.updateOne(
      { _id: child._id },
      { $set: { path: childDestination, status: STATUS_RENAMING, historyTransition: { operationId: childMember.operationId, kind: 'rename' } } },
    );
    const member = await PageHistoryOperation.findById(childMember._id).orFail();
    const reindex = jest.spyOn(searchIndex, 'indexPageInSearchById').mockResolvedValue(undefined);
    try {
      expect(await resumeSubtreeMemberCommand(crowi, member)).toBe('resumed');
      expect(reindex.mock.calls.map(([, id]) => id)).toEqual([String(child._id)]);
    } finally {
      reindex.mockRestore();
    }
  });

  test('AC-5: a resend after the child page already sits at its destination resumes from the durable member row', async () => {
    const root = await createReadyPage('/subtree/durable-resume');
    const child = await createReadyPage('/subtree/durable-resume/child');
    const destination = '/subtree/durable-resume-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);

    // The child's transition was entered (Page moved, transition held) but
    // never finished — a resend with the same key must resume from the
    // durable row's fromPath/toPath rather than re-deriving them from the
    // already-moved Page.
    await Page.updateOne(
      { _id: child._id },
      { $set: { path: childDestination, status: STATUS_RENAMING, historyTransition: { operationId: childMember.operationId, kind: 'rename' } } },
    );

    const outcome = await run(root, destination, key);

    expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination, status: STATUS_PUBLISHED, historyTransition: null });
    expect((await PageHistoryOperation.findById(childMember._id).lean()).result?.status).toBe('succeeded');
  });

  test('a losing exit-CAS delivery settles its member from the grouped event instead of reporting failure', async () => {
    const root = await createReadyPage('/subtree/durable-authority');
    const child = await createReadyPage('/subtree/durable-authority/child');
    const destination = '/subtree/durable-authority-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
    const memberKey = deriveMemberKey(key, child._id);

    // Both deliveries are held at the SAME afterEnter point (the sync every
    // real "two deliveries entered, one is about to lose the exit CAS"
    // interleaving needs) and released together.
    const updateRevisionListByPath = Revision.updateRevisionListByPath.bind(Revision);
    let afterEnterCalls = 0;
    let releaseAfterEnter: (() => void) | undefined;
    const afterEnterGate = new Promise<void>((resolve) => {
      releaseAfterEnter = resolve;
    });
    let bothAtGate: (() => void) | undefined;
    const bothAtGatePromise = new Promise<void>((resolve) => {
      bothAtGate = resolve;
    });
    const revisionSpy = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementation(async (path, updateData) => {
      afterEnterCalls += 1;
      if (afterEnterCalls === 2) bothAtGate?.();
      await afterEnterGate;
      return updateRevisionListByPath(path, updateData);
    });

    // Only the FIRST terminal write for this member is held — that is
    // whichever delivery reaches `completeOperation` first, normally the
    // exit-CAS winner. Holding it keeps `result` durably `null` until the
    // losing delivery has actually performed its decisive read.
    let trackFinalRead = false;
    let finalReadCalls = 0;
    let releaseCompletion: (() => void) | undefined;
    const completionGate = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    const findOne = PageHistoryOperation.findOne.bind(PageHistoryOperation);
    const findOneSpy = jest.spyOn(PageHistoryOperation, 'findOne').mockImplementation((filter, projection, options) => {
      const query = findOne(filter, projection, options);
      const f = filter as { idempotencyKey?: string };
      if (trackFinalRead && f?.idempotencyKey === memberKey) {
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          const value = await exec();
          finalReadCalls += 1;
          if (finalReadCalls === 1) releaseCompletion?.();
          return value;
        }) as typeof query.exec;
      }
      return query;
    });
    const findOneAndUpdate = PageHistoryOperation.findOneAndUpdate.bind(PageHistoryOperation);
    let completionCalls = 0;
    const completionSpy = jest.spyOn(PageHistoryOperation, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      const query = findOneAndUpdate(filter, update, options);
      const f = filter as { operationId?: string; result?: unknown };
      if (f?.operationId === childMember.operationId && f?.result === null) {
        completionCalls += 1;
        if (completionCalls === 1) {
          const exec = query.exec.bind(query);
          query.exec = (async () => {
            await completionGate;
            return exec();
          }) as typeof query.exec;
        }
      }
      return query;
    });

    const firstDelivery = run(root, destination, key);
    const secondDelivery = run(root, destination, key);
    await bothAtGatePromise;
    // Everything that reads this member's record before this point is one of
    // the two deliveries' own preliminary lookups, not the decisive read the
    // repro targets — only start counting once both are past afterEnter.
    trackFinalRead = true;
    releaseAfterEnter?.();

    const outcomes = await Promise.all([firstDelivery, secondDelivery]);
    revisionSpy.mockRestore();
    findOneSpy.mockRestore();
    completionSpy.mockRestore();

    expect(outcomes.every((outcome) => outcome.status === 'completed')).toBe(true);
    expect(outcomes.every((outcome) => outcome.status === 'completed' && outcome.failures.length === 0)).toBe(true);
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination });
    expect(await PageHistoryEvent.countDocuments({ page: child._id, kind: 'page_renamed' })).toBe(1);
    expect((await PageHistoryOperation.findById(childMember._id).lean()).result?.status).toBe('succeeded');
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean()).result?.status).toBe('succeeded');
  });

  test('an exception raised after the exit CAS commits still settles the member from durable evidence', async () => {
    const root = await createReadyPage('/subtree/catch-durable-evidence');
    const key = nextKey();
    const pageEvent = crowi.event('Page');
    const emitSpy = jest.spyOn(pageEvent, 'emit').mockImplementation(((name: string) => {
      // The transition (Page CAS + grouped event materialize) already
      // committed by the time this fires — throwing here reaches
      // `outcomeFromCurrentMember` through the `catch` in `subtreeRenameCommand`
      // with the durable evidence already in place, but `result` still null.
      if (name === 'update') throw new Error('a post-commit listener failed');
      return true;
    }) as never);

    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(root, '/subtree/catch-durable-evidence-moved', key);
    } finally {
      emitSpy.mockRestore();
    }

    expect(outcome.status).toBe('completed');
    expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: '/subtree/catch-durable-evidence-moved' });
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean()).result?.status).toBe('succeeded');
  });

  test('a failed durable-evidence read still reports member failure instead of asserting success', async () => {
    const root = await createReadyPage('/subtree/unreadable-evidence');
    const child = await createReadyPage('/subtree/unreadable-evidence/child');
    const destination = '/subtree/unreadable-evidence-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
    const memberKey = deriveMemberKey(key, child._id);

    const revisionSpy = jest.spyOn(Revision, 'updateRevisionListByPath').mockRejectedValueOnce(new Error('transient revision write failure'));
    const findOne = PageHistoryOperation.findOne.bind(PageHistoryOperation);
    let matchingCalls = 0;
    const findOneSpy = jest.spyOn(PageHistoryOperation, 'findOne').mockImplementation((filter, projection, options) => {
      const f = filter as { idempotencyKey?: string };
      if (f?.idempotencyKey === memberKey) {
        matchingCalls += 1;
        // The first two matching reads are the delivery's own preliminary
        // lookups (unaffected by this repro); only the third — the decisive
        // read inside `outcomeFromCurrentMember` — fails here.
        if (matchingCalls > 2) throw new Error('durable evidence read failed');
      }
      return findOne(filter, projection, options);
    });

    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(root, destination, key);
    } finally {
      revisionSpy.mockRestore();
      findOneSpy.mockRestore();
    }

    expect(outcome.status === 'completed' && outcome.failures).toEqual([{ oldPath: child.path, error: `Failed to update page (${child.path}).` }]);
    expect((await PageHistoryOperation.findById(childMember._id).lean()).result).toBeNull();
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination, historyTransition: { operationId: childMember.operationId } });
  });

  test('AC-30: destination state is not completion evidence, but the grouped event row is', async () => {
    const root = await createReadyPage('/subtree/stale-derivation');
    const child = await createReadyPage('/subtree/stale-derivation/child');
    const destination = '/subtree/stale-derivation-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
    await PageHistoryOperation.deleteOne({ _id: childMember._id });
    await Page.updateOne({ _id: child._id }, { $set: { path: childDestination } });

    await run(root, destination, key);

    const recreated = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: child._id });
    expect(recreated.result).toBeNull();
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination });

    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });
    await PageHistoryEvent.create({
      page: child._id,
      sequence: 99,
      kind: 'page_renamed',
      actor: user._id,
      occurredAt: new Date(),
      operationId: recreated.operationId,
      source: 'web',
      payload: { fromPath: child.path, toPath: childDestination, redirectCreated: false, subtree: true },
    });
    expect(await PageHistoryEvent.countDocuments({ page: child._id, operationId: rootOperation.groupOperationId, kind: 'page_renamed' })).toBe(0);
    await runPageHistoryRepair(crowi, { transitions: true, minAgeMs: 0 });
    expect((await PageHistoryOperation.findById(recreated._id).lean()).result).toBeNull();

    await PageHistoryEvent.deleteMany({ page: child._id });
    await PageHistoryEvent.create({
      page: child._id,
      sequence: 99,
      kind: 'page_renamed',
      actor: user._id,
      occurredAt: new Date(),
      operationId: rootOperation.groupOperationId,
      source: 'web',
      payload: { fromPath: child.path, toPath: childDestination, redirectCreated: false, subtree: true },
    });
    await runPageHistoryRepair(crowi, { transitions: true, minAgeMs: 0 });
    expect((await PageHistoryOperation.findById(recreated._id).lean()).result?.status).toBe('succeeded');
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result?.status).toBe('succeeded');
  });

  test('the repair sweep settles the root after a missing subtree member becomes moot', async () => {
    const root = await createReadyPage('/subtree/sweep-moot');
    const child = await createReadyPage('/subtree/sweep-moot/child');
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, '/subtree/sweep-moot-moved', key);
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });
    await Page.deleteOne({ _id: child._id });

    await runPageHistoryRepair(crowi, { transitions: true, minAgeMs: 0 });

    expect((await PageHistoryOperation.findById(childMember._id).lean()).result?.status).toBe('moot');
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result?.status).toBe('succeeded');
  });

  test('the repair sweep settles the root after an unentered subtree member ages out as failed', async () => {
    const root = await createReadyPage('/subtree/sweep-failed');
    const child = await createReadyPage('/subtree/sweep-failed/child');
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, '/subtree/sweep-failed-moved', key);
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });

    await runPageHistoryRepair(crowi, { transitions: true, minAgeMs: 0 });

    expect((await PageHistoryOperation.findById(childMember._id).lean()).result?.status).toBe('failed');
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result?.status).toBe('succeeded');
  });

  test('a partial sealed member does not let the shared settlement helper settle the durable root', async () => {
    const root = await createReadyPage('/subtree/shared-partial');
    const child = await createReadyPage('/subtree/shared-partial/child');
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, '/subtree/shared-partial-moved', key);
    await PageHistoryOperation.updateOne({ _id: childMember._id }, { $set: { result: { status: 'partial', completedAt: new Date() } } });
    const rootMember = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id });
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });

    await settleSubtreeRootAfterMember(crowi, rootMember);

    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result).toBeNull();
  });

  test('the request path leaves the durable root unsettled when a sealed member result is partial', async () => {
    const root = await createReadyPage('/subtree/request-partial');
    const child = await createReadyPage('/subtree/request-partial/child');
    const destination = '/subtree/request-partial-moved';
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, destination, key);
    await PageHistoryOperation.updateOne({ _id: childMember._id }, { $set: { result: { status: 'partial', completedAt: new Date() } } });
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });

    await run(root, destination, key);

    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result).toBeNull();
  });

  test('owned-elsewhere after this member committed leaves its durable result unsettled', async () => {
    const root = await createReadyPage('/subtree/owned-after-commit');
    const child = await createReadyPage('/subtree/owned-after-commit/child');
    const destination = '/subtree/owned-after-commit-moved';
    const laterPath = '/subtree/later-rename';
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, destination, key);
    await Page.updateOne(
      { _id: child._id },
      { $set: { path: laterPath, status: STATUS_RENAMING, historyTransition: { operationId: 'later-operation', kind: 'rename' } } },
    );

    await run(root, destination, key);

    expect((await PageHistoryOperation.findById(childMember._id).lean()).result).toBeNull();
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: laterPath });
  });

  test('contended while a sibling delivery enters leaves the shared member unsettled', async () => {
    const root = await createReadyPage('/subtree/contended-sibling');
    const child = await createReadyPage('/subtree/contended-sibling/child');
    const destination = '/subtree/contended-sibling-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
    const findOneAndUpdate = Page.findOneAndUpdate.bind(Page);
    const enterSpy = jest.spyOn(Page, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      const transitionFilter = filter as { _id?: Types.ObjectId; historyTransition?: null };
      if (String(transitionFilter._id) === String(child._id) && transitionFilter.historyTransition === null) {
        return findOneAndUpdate({ _id: new Types.ObjectId() }, update, options);
      }
      return findOneAndUpdate(filter, update, options);
    });
    const findById = Page.findById.bind(Page);
    let classificationReads = 0;
    const findSpy = jest.spyOn(Page, 'findById').mockImplementation((pageId, projection, options) => {
      const query = findById(pageId, projection, options);
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        const value = await exec();
        const selected = query.projection() as Record<string, unknown> | null;
        if (String(pageId) === String(child._id) && selected?.historyTransition === 1) {
          classificationReads += 1;
          if (classificationReads === 3) {
            await Page.updateOne(
              { _id: child._id },
              { $set: { path: childDestination, status: STATUS_RENAMING, historyTransition: { operationId: childMember.operationId, kind: 'rename' } } },
            );
          }
        }
        return value;
      }) as typeof query.exec;
      return query;
    });

    try {
      await run(root, destination, key);
    } finally {
      findSpy.mockRestore();
      enterSpy.mockRestore();
    }

    expect((await PageHistoryOperation.findById(childMember._id).lean()).result).toBeNull();
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination });
  });

  test('page-missing without a grouped event does not settle the durable member succeeded', async () => {
    const root = await createReadyPage('/subtree/missing-after-commit');
    const child = await createReadyPage('/subtree/missing-after-commit/child');
    const destination = '/subtree/missing-after-commit-moved';
    const key = nextKey();
    const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
    const findOneAndUpdate = Page.findOneAndUpdate.bind(Page);
    const enterSpy = jest.spyOn(Page, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      const transitionFilter = filter as { _id?: Types.ObjectId; historyTransition?: null };
      if (String(transitionFilter._id) === String(child._id) && transitionFilter.historyTransition === null) {
        return findOneAndUpdate({ _id: new Types.ObjectId() }, update, options);
      }
      return findOneAndUpdate(filter, update, options);
    });
    const findById = Page.findById.bind(Page);
    let returnedMissing = false;
    const findSpy = jest.spyOn(Page, 'findById').mockImplementation((pageId, projection, options) => {
      const query = findById(pageId, projection, options);
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        const selected = query.projection() as Record<string, unknown> | null;
        if (!returnedMissing && String(pageId) === String(child._id) && selected?.historyTransition === 1) {
          returnedMissing = true;
          await Page.updateOne({ _id: child._id }, { $set: { path: childDestination, historyTransition: null } });
          return null;
        }
        return exec();
      }) as typeof query.exec;
      return query;
    });

    try {
      await run(root, destination, key);
    } finally {
      findSpy.mockRestore();
      enterSpy.mockRestore();
    }

    expect((await PageHistoryOperation.findById(childMember._id).lean()).result).toBeNull();
    expect(await Page.findById(child._id).lean()).toMatchObject({ path: childDestination });
  });

  test('an exception after entry leaves the member repairable instead of settling it failed', async () => {
    const root = await createReadyPage('/subtree/after-enter-error');
    const key = nextKey();
    const revisionSpy = jest.spyOn(Revision, 'updateRevisionListByPath').mockRejectedValueOnce(new Error('transient revision write failure'));

    const first = await run(root, '/subtree/after-enter-error-moved', key);
    revisionSpy.mockRestore();

    const member = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id });
    expect(first.status === 'completed' && first.failures).toHaveLength(1);
    expect(member.result).toBeNull();
    expect(await Page.findById(root._id).lean()).toMatchObject({
      path: '/subtree/after-enter-error-moved',
      status: STATUS_RENAMING,
      historyTransition: { operationId: member.operationId },
    });

    await runPageHistoryRepair(crowi, { transitions: true });

    expect((await PageHistoryOperation.findById(member._id).lean()).result.status).toBe('succeeded');
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean()).result.status).toBe('succeeded');
  });

  test('a transient preliminary read failure does not stop sibling workers and remains replayable', async () => {
    const root = await createReadyPage('/subtree/read-error');
    const children: PageDocument[] = [];
    for (let index = 0; index < RENAME_TREE_CONCURRENCY + 1; index += 1) {
      children.push(await createReadyPage(`/subtree/read-error/child-${index}`));
    }
    const key = nextKey();
    const failedChild = children[children.length - 1];
    const findById = Page.findById.bind(Page);
    let injected = false;
    const findSpy = jest.spyOn(Page, 'findById').mockImplementation((pageId, projection, options) => {
      if (!injected && String(pageId) === String(failedChild._id)) {
        injected = true;
        throw new Error('transient member read failure');
      }
      return findById(pageId, projection, options);
    });

    let first: Awaited<ReturnType<typeof run>>;
    try {
      first = await run(root, '/subtree/read-error-moved', key);
    } finally {
      findSpy.mockRestore();
    }

    expect(first.status).toBe('completed');
    expect(first.status === 'completed' && first.failures).toHaveLength(1);
    for (const [index, child] of children.slice(0, -1).entries()) {
      expect(await Page.findById(child._id).lean()).toMatchObject({ path: `/subtree/read-error-moved/child-${index}` });
    }
    expect(await Page.findById(failedChild._id).lean()).toMatchObject({ path: `/subtree/read-error/child-${children.length - 1}` });

    const replay = await run(root, '/subtree/read-error-moved', key);

    expect(replay.status === 'completed' && replay.failures).toEqual([]);
    expect(await Page.findById(root._id).lean()).toMatchObject({ path: '/subtree/read-error-moved' });
    expect(await Page.findById(failedChild._id).lean()).toMatchObject({ path: `/subtree/read-error-moved/child-${children.length - 1}` });
    expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean()).result.status).toBe('succeeded');
  });

  test('does not move a sealed member whose current path only contains the old prefix later in the string', async () => {
    const root = await createReadyPage('/subtree/prefix');
    const movedAway = await createReadyPage('/subtree/prefix/child');
    const key = nextKey();
    await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-/subtree/new-prefix`,
      memberPageIds: [root._id, movedAway._id],
      groupOperationId: `group-${key}`,
    });
    await Page.updateOne({ _id: movedAway._id }, { $set: { path: '/archive/subtree/prefix/child' } });

    const outcome = await run(root, '/subtree/new-prefix', key);

    expect(outcome.status === 'completed' && outcome.failures).toEqual([
      { oldPath: '/archive/subtree/prefix/child', error: 'Failed to update page (/archive/subtree/prefix/child).' },
    ]);
    expect(await Page.findById(movedAway._id).lean()).toMatchObject({ path: '/archive/subtree/prefix/child' });
  });

  test('the transition repair sweep settles a stranded root after an earlier pass terminalized every member', async () => {
    const root = await createReadyPage('/subtree/repair-terminal-root');
    const child = await createReadyPage('/subtree/repair-terminal-root/child');
    const key = nextKey();
    const { childMember } = await createSealedSubtreeState(root, child, '/subtree/repair-terminal-root-moved', key);
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });
    await PageHistoryOperation.updateOne({ _id: childMember._id }, { $set: { result: { status: 'failed', completedAt: new Date() } } });

    const repair = await runPageHistoryRepair(crowi, { transitions: true });

    expect(repair.transitions?.reports).toContainEqual({
      operationId: rootOperation.operationId,
      pageId: null,
      path: null,
      action: 'completed',
      reason: 'subtree-root-settled',
    });
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result.status).toBe('succeeded');
  });

  test('the transition repair sweep reports but does not settle a root with no member records', async () => {
    const root = await createReadyPage('/subtree/repair-empty-root');
    const key = nextKey();
    const rootOperation = await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `root-${key}`,
      requestFingerprint: `fingerprint-${String(root._id)}-/subtree/repair-empty-root-moved`,
      memberPageIds: [root._id],
      groupOperationId: `group-${key}`,
    });

    const repair = await runPageHistoryRepair(crowi, { transitions: true });

    expect(repair.transitions?.reports).toContainEqual({
      operationId: rootOperation.operationId,
      pageId: null,
      path: null,
      action: 'blocked',
      reason: 'subtree-root-members-incomplete',
    });
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result).toBeNull();
  });

  test('the repair table resumes a stalled subtree member with the root event grouping id', async () => {
    const root = await createReadyPage('/subtree/repair-member');
    await Page.updateOne({ _id: root._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
    const key = nextKey();
    const first = await run(root, '/subtree/repair-member-moved', key);
    expect(first.status).toBe('completed');
    const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key });
    const member = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id });
    expect(member.result).toBeNull();

    await Page.updateOne({ _id: root._id }, { $set: { pendingHistoryEntry: null } });
    const repair = await runPageHistoryRepair(crowi, { transitions: true });

    expect(repair.transitions?.reports).toContainEqual(
      expect.objectContaining({ operationId: member.operationId, action: 'resumed', reason: 'transition-held-by-operation' }),
    );
    expect(await PageHistoryEvent.countDocuments({ page: root._id, operationId: rootOperation.groupOperationId, kind: 'page_renamed' })).toBe(1);
    expect((await PageHistoryOperation.findById(member._id).lean()).result.status).toBe('succeeded');
    expect((await PageHistoryOperation.findById(rootOperation._id).lean()).result.status).toBe('succeeded');
  });

  test('repair selects the subtree root belonging to the member actor', async () => {
    const page = await createReadyPage('/subtree/repair-actor');
    const key = nextKey();
    const memberKey = deriveMemberKey(key, page._id);
    const wrongRoot = await PageHistoryOperation.create({
      actor: user._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `wrong-root-${key}`,
      requestFingerprint: 'wrong-root-fingerprint',
      memberPageIds: [page._id],
      groupOperationId: `wrong-group-${key}`,
    });
    const rightRoot = await PageHistoryOperation.create({
      actor: otherUser._id,
      command: 'subtree_rename',
      idempotencyKey: key,
      operationId: `right-root-${key}`,
      requestFingerprint: 'right-root-fingerprint',
      memberPageIds: [page._id],
      groupOperationId: `right-group-${key}`,
    });
    const member = await PageHistoryOperation.create({
      actor: otherUser._id,
      command: 'subtree_rename_member',
      idempotencyKey: memberKey,
      operationId: `member-${key}`,
      requestFingerprint: createMemberFingerprint(page._id, page.path, '/subtree/repair-actor-moved'),
      page: page._id,
      fromPath: page.path,
      toPath: '/subtree/repair-actor-moved',
      fromStatus: page.status,
      fromStatusPresent: true,
      toStatus: page.status,
      createRedirect: false,
      source: 'web',
    });
    await Page.updateOne(
      { _id: page._id },
      { $set: { path: '/subtree/repair-actor-moved', status: STATUS_RENAMING, historyTransition: { operationId: member.operationId, kind: 'rename' } } },
    );

    expect(await resumeSubtreeMemberCommand(crowi, member)).toBe('resumed');
    expect(await PageHistoryEvent.countDocuments({ page: page._id, operationId: rightRoot.groupOperationId })).toBe(1);
    expect(await PageHistoryEvent.countDocuments({ page: page._id, operationId: wrongRoot.groupOperationId })).toBe(0);
  });

  describe('feature-rename-promotes-untracked-page: rename promotes an untracked (pointer-carrying) member in place', () => {
    test('AC-1: an untracked member with an owned revision pointer is promoted, moved, and reported as a success (repro-then-fix)', async () => {
      const root = await createReadyPage('/subtree/untracked-promote');
      const child = await createUntrackedPageWithRevision('/subtree/untracked-promote/child');

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/untracked-promote-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-untracked-promote`,
        createRedirectPage: false,
      });

      // Untracked member promotion: verify event is written and member
      // is reported as success (durable-evidence check passes).
      expect(outcome.status).toBe('completed');
      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
      expect(outcome.status === 'completed' && outcome.successes.map((page) => String(page._id)).sort()).toEqual([root._id, child._id].map(String).sort());

      const reloadedChild = await Page.findById(child._id).lean();
      expect(reloadedChild).toMatchObject({ path: '/subtree/untracked-promote-moved/child' });
      expect(reloadedChild.historyTracking?.state).toBe('ready');
      expect(reloadedChild.historySequence).toBe(2);

      const events = await PageHistoryEvent.find({ page: child._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].payload.subtree).toBe(true);
      expect(events[0].sequence).toBe(2);

      const revisions = await Revision.find({ page: child._id }).lean();
      expect(revisions).toHaveLength(1);
      expect(revisions[0].historySequence).toBe(1);
    });

    test('AC-3: history reads back content#1 then event#2, and an older revision below the boundary stays unsequenced', async () => {
      const root = await createReadyPage('/subtree/untracked-history');
      const child = await createUntrackedPageWithRevision('/subtree/untracked-history/child', 'current');
      const older = await Revision.create({
        page: child._id,
        path: child.path,
        body: 'older',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(Date.now() - 60_000),
      });
      const currentRevisionId = child.revision;

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/untracked-history-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-untracked-history`,
        createRedirectPage: false,
      });
      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);

      const result = await readPageHistory(crowi, { pageId: child._id, viewerId: user._id, limit: 50, cursor: null });
      expect(result.tracking.state).toBe('ready');
      expect(result.entries.map((entry) => ({ type: entry.type, sequence: entry.sequence, id: entry.id }))).toEqual([
        { type: 'page_event', sequence: 2, id: expect.any(String) },
        { type: 'content_revision', sequence: 1, id: String(currentRevisionId) },
        { type: 'content_revision', sequence: null, id: String(older._id) },
      ]);
    });

    test('AC-4: a member whose promotion is contended does not move, and a resend with the same key promotes and succeeds', async () => {
      const root = await createReadyPage('/subtree/untracked-contended');
      const child = await createUntrackedPageWithRevision('/subtree/untracked-contended/child');
      const key = nextKey();

      const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence').mockResolvedValueOnce({ allocated: false, reason: 'contended' });
      let first: Awaited<ReturnType<typeof run>>;
      try {
        first = await subtreeRenameCommand(crowi, {
          page: root,
          pageId: root._id,
          memberPages: [root, child],
          toPath: '/subtree/untracked-contended-moved',
          actor: user._id,
          user,
          source: 'web',
          idempotencyKey: key,
          // Matches `run()`'s own default fingerprint formula (root id +
          // toPath) so the resend below — issued through `run()` — resolves
          // as the SAME request rather than a fingerprint-mismatch.
          requestFingerprint: `fingerprint-${String(root._id)}-/subtree/untracked-contended-moved`,
          createRedirectPage: false,
        });
      } finally {
        allocateSpy.mockRestore();
      }

      expect(first.status === 'completed' && first.failures).toEqual([{ oldPath: child.path, error: `Failed to update page (${child.path}).` }]);
      const stillOld = await Page.findById(child._id).lean();
      expect(stillOld.path).toBe(child.path);
      expect(stillOld.historyTracking).toBeUndefined();
      expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: child._id }).lean()).result).toBeNull();

      const replay = await run(root, '/subtree/untracked-contended-moved', key);

      expect(replay.status === 'completed' && replay.failures).toEqual([]);
      const moved = await Page.findById(child._id).lean();
      expect(moved.path).toBe('/subtree/untracked-contended-moved/child');
      expect(moved.historyTracking?.state).toBe('ready');
      expect(await PageHistoryEvent.countDocuments({ page: child._id, kind: 'page_renamed' })).toBe(1);
    });

    test('AC-5/AC-16(d): a concurrent content save that wins the promotion race does not get a doubled sequence, and the move still succeeds without a resend', async () => {
      const root = await createReadyPage('/subtree/untracked-race');
      const child = await createUntrackedPageWithRevision('/subtree/untracked-race/child');
      const oldRevisionId = child.revision;

      const originalExists = Revision.exists.bind(Revision);
      let injected = false;
      const existsSpy = jest.spyOn(Revision, 'exists').mockImplementation((filter: Record<string, unknown>) => {
        const query = originalExists(filter);
        if (!injected && String(filter._id) === String(oldRevisionId)) {
          injected = true;
          const exec = query.exec.bind(query);
          query.exec = (async () => {
            // Lands the concurrent content save's pointer move + its OWN
            // (non-promotionOnly) promotion strictly between rename's
            // ownership check and its own allocator call — the exact
            // interleaving §処理・データフロー 手順7〜10 describes.
            const current = (await Page.findById(child._id)) as PageDocument;
            const newRevision = await Revision.prepareRevision(current, 'concurrent-save', user, { format: 'markdown' });
            await pushRevisionForTest(current, newRevision, user);
            return exec();
          }) as typeof query.exec;
        }
        return query;
      });

      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await subtreeRenameCommand(crowi, {
          page: root,
          pageId: root._id,
          memberPages: [root, child],
          toPath: '/subtree/untracked-race-moved',
          actor: user._id,
          user,
          source: 'web',
          idempotencyKey: nextKey(),
          requestFingerprint: `fingerprint-${String(root._id)}-untracked-race`,
          createRedirectPage: false,
        });
      } finally {
        existsSpy.mockRestore();
      }

      // AC-16(d): the move succeeds in the SAME request, no resend needed —
      // `not-eligible` (promotionOnly kept the old pointer from claiming the
      // next sequence) still proceeds to the ordinary ready-page rename.
      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);

      const finalChild = await Page.findById(child._id).lean();
      expect(finalChild.path).toBe('/subtree/untracked-race-moved/child');
      expect(finalChild.historyTracking?.state).toBe('ready');
      expect(finalChild.historySequence).toBe(2); // the winner's content (1) + this rename's event (2)

      const reloadedOld = await Revision.findById(oldRevisionId).lean();
      expect(reloadedOld?.historySequence).toBeUndefined(); // never claimed a sequence
      const revisions = await Revision.find({ page: child._id }).sort({ createdAt: 1 }).lean();
      expect(revisions).toHaveLength(2);
      expect(revisions[1].historySequence).toBe(1); // the concurrent save's own revision, not the stale pointer

      const events = await PageHistoryEvent.find({ page: child._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].sequence).toBe(2);
    });
  });

  describe('feature-subtree-rename-no-event-member: subtree members that never produce a page_renamed event', () => {
    test('settles a revision-less member from the untracked projection instead of reporting a partial failure', async () => {
      const root = await createReadyPage('/subtree/no-event-member/no-pointer');
      const child = await createUntrackedPageWithoutRevision('/subtree/no-event-member/no-pointer/child');

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/no-event-member/no-pointer-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-no-pointer`,
        createRedirectPage: false,
      });

      expect(outcome.status).toBe('completed');
      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);

      const reloadedChild = await Page.findById(child._id).lean();
      expect(reloadedChild).toMatchObject({ path: '/subtree/no-event-member/no-pointer-moved/child' });
      expect(reloadedChild?.historyTracking?.state ?? 'untracked').toBe('untracked');
      expect(reloadedChild?.pendingHistoryEntry ?? null).toBeNull();
      expect(await PageHistoryEvent.countDocuments({ page: child._id })).toBe(0);
    });

    test('settles a member whose revision pointer fails the ownership check', async () => {
      const root = await createReadyPage('/subtree/no-event-member/ownership-check');
      const child = await createUntrackedPageWithOrphanRevision('/subtree/no-event-member/ownership-check/child');

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/no-event-member/ownership-check-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-ownership-check`,
        createRedirectPage: false,
      });

      expect(outcome.status).toBe('completed');
      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);

      const reloadedChild = await Page.findById(child._id).lean();
      expect(reloadedChild).toMatchObject({ path: '/subtree/no-event-member/ownership-check-moved/child' });
      expect(reloadedChild?.historyTracking?.state ?? 'untracked').toBe('untracked');
      expect(await PageHistoryEvent.countDocuments({ page: child._id })).toBe(0);
    });

    test('terminates both the no-event member and its root as succeeded', async () => {
      const root = await createReadyPage('/subtree/no-event-member/terminates');
      const child = await createUntrackedPageWithoutRevision('/subtree/no-event-member/terminates/child');
      const key = nextKey();

      await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/no-event-member/terminates-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: key,
        requestFingerprint: `fingerprint-${String(root._id)}-terminates`,
        createRedirectPage: false,
      });

      const childMember = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: child._id }).lean();
      const rootMember = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: root._id }).lean();
      const rootOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean();

      expect(childMember?.result?.status).toBe('succeeded');
      expect(rootMember?.result?.status).toBe('succeeded');
      expect(rootOperation?.result?.status).toBe('succeeded');
    });

    test('terminates every member of a subtree that mixes no-event and tracked pages', async () => {
      const root = await createReadyPage('/subtree/no-event-member/mixed');
      const trackedChild = await createReadyPage('/subtree/no-event-member/mixed/tracked-child');
      const noEventChild = await createUntrackedPageWithoutRevision('/subtree/no-event-member/mixed/no-event-child');
      const key = nextKey();

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, trackedChild, noEventChild],
        toPath: '/subtree/no-event-member/mixed-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: key,
        requestFingerprint: `fingerprint-${String(root._id)}-mixed`,
        createRedirectPage: false,
      });

      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
      const memberKeys = [root._id, trackedChild._id, noEventChild._id].map((pageId) => deriveMemberKey(key, pageId));
      const members = await PageHistoryOperation.find({ command: 'subtree_rename_member', idempotencyKey: { $in: memberKeys } }).lean();
      expect(members).toHaveLength(3);
      for (const member of members) expect(member.result?.status).toBe('succeeded');
      expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
      expect(await PageHistoryEvent.countDocuments({ page: trackedChild._id, kind: 'page_renamed' })).toBe(1);
      expect(await PageHistoryEvent.countDocuments({ page: noEventChild._id })).toBe(0);
    });

    test('still settles an event-producing member through the existing evidence path', async () => {
      const root = await createReadyPage('/subtree/no-event-member/tracked-regression');
      const child = await createReadyPage('/subtree/no-event-member/tracked-regression/child');

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, child],
        toPath: '/subtree/no-event-member/tracked-regression-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-tracked-regression`,
        createRedirectPage: false,
      });

      expect(outcome.status === 'completed' && outcome.failures).toEqual([]);
      const events = await PageHistoryEvent.find({ page: child._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect((await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: child._id }).lean())?.result?.status).toBe('succeeded');
    });

    test('refuses projection for a ready member without an event row', async () => {
      const operation = {
        page: new Types.ObjectId(),
        operationId: 'unit-ready-member',
        command: 'subtree_rename_member',
        fromPath: '/subtree/no-event-member/unit/ready',
        toPath: '/subtree/no-event-member/unit/ready-moved',
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        toStatus: STATUS_PUBLISHED,
      } as never;
      const page = {
        path: '/subtree/no-event-member/unit/ready-moved',
        status: STATUS_PUBLISHED,
        historyTransition: null,
        historyTracking: { state: 'ready' as const },
        pendingHistoryEntry: null,
      };

      expect(await hasOperationCompletionEvidence(crowi, operation, { eventOperationId: 'unit-ready-event-op', page })).toBe(false);
    });

    test('accepts projection for an untracked member only when the page is at toPath with its transition released', async () => {
      const operation = {
        page: new Types.ObjectId(),
        operationId: 'unit-untracked-member',
        command: 'subtree_rename_member',
        fromPath: '/subtree/no-event-member/unit/untracked',
        toPath: '/subtree/no-event-member/unit/untracked-moved',
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        toStatus: STATUS_PUBLISHED,
      } as never;
      const eventOperationId = 'unit-untracked-event-op';
      const atDestinationReleased = {
        path: '/subtree/no-event-member/unit/untracked-moved',
        status: STATUS_PUBLISHED,
        historyTransition: null,
        historyTracking: null,
        pendingHistoryEntry: null,
      };

      expect(await hasOperationCompletionEvidence(crowi, operation, { eventOperationId, page: atDestinationReleased })).toBe(true);

      const heldByAnotherOperation = { ...atDestinationReleased, historyTransition: { operationId: 'unit-other-operation', kind: 'rename' } };
      expect(await hasOperationCompletionEvidence(crowi, operation, { eventOperationId, page: heldByAnotherOperation })).toBe(false);

      const stillAtOrigin = { ...atDestinationReleased, path: '/subtree/no-event-member/unit/untracked' };
      expect(await hasOperationCompletionEvidence(crowi, operation, { eventOperationId, page: stillAtOrigin })).toBe(false);
    });

    test('keeps reporting failure for a member the subtree move could not carry, even on an untracked page', async () => {
      const root = await createReadyPage('/subtree/no-event-member/immovable');
      const strandedChild = await createUntrackedPageWithoutRevision('/subtree/elsewhere/no-event-member-child');

      const outcome = await subtreeRenameCommand(crowi, {
        page: root,
        pageId: root._id,
        memberPages: [root, strandedChild],
        toPath: '/subtree/no-event-member/immovable-moved',
        actor: user._id,
        user,
        source: 'web',
        idempotencyKey: nextKey(),
        requestFingerprint: `fingerprint-${String(root._id)}-immovable`,
        createRedirectPage: false,
      });

      expect(outcome.status).toBe('completed');
      expect(outcome.status === 'completed' && outcome.failures).toEqual([
        { oldPath: strandedChild.path, error: `Failed to update page (${strandedChild.path}).` },
      ]);

      const reloadedStranded = await Page.findById(strandedChild._id).lean();
      expect(reloadedStranded?.path).toBe(strandedChild.path);

      const memberOperation = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: strandedChild._id }).lean();
      expect(memberOperation?.fromPath).toBe(memberOperation?.toPath);
      expect(memberOperation?.result).toBeNull();
    });

    test('settles a no-event member from a replay, from the resumer, and from the repair sweep', async () => {
      // already-settled redelivery: the move landed (page at destination,
      // transition released) but the prior delivery never reached
      // `completeOperation` — a resend must settle it from the same
      // projection, not attempt to move an already-moved page again.
      {
        const root = await createReadyPage('/subtree/no-event-member/replay');
        const child = await createUntrackedPageWithoutRevision('/subtree/no-event-member/replay/child');
        const destination = '/subtree/no-event-member/replay-moved';
        const key = nextKey();
        const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
        await Page.updateOne({ _id: child._id }, { $set: { path: childDestination } });

        await run(root, destination, key);

        expect((await PageHistoryOperation.findById(childMember._id).lean())?.result?.status).toBe('succeeded');
        expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
      }

      // resumeSubtreeMemberCommand: a prior delivery crashed between the
      // enter and exit CAS, so the page is mid-transition, still owned by
      // this member's operationId.
      {
        const root = await createReadyPage('/subtree/no-event-member/resume');
        const child = await createUntrackedPageWithoutRevision('/subtree/no-event-member/resume/child');
        const destination = '/subtree/no-event-member/resume-moved';
        const key = nextKey();
        const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
        await Page.updateOne(
          { _id: child._id },
          { $set: { path: childDestination, status: STATUS_RENAMING, historyTransition: { operationId: childMember.operationId, kind: 'rename' } } },
        );

        expect(await resumeSubtreeMemberCommand(crowi, childMember)).toBe('resumed');

        expect((await PageHistoryOperation.findById(childMember._id).lean())?.result?.status).toBe('succeeded');
        expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
      }

      // repair sweep: same stranded-mid-transition shape as above, but
      // found and finished by the operator sweep instead of a live request.
      {
        const root = await createReadyPage('/subtree/no-event-member/sweep');
        const child = await createUntrackedPageWithoutRevision('/subtree/no-event-member/sweep/child');
        const destination = '/subtree/no-event-member/sweep-moved';
        const key = nextKey();
        const { childDestination, childMember } = await createSealedSubtreeState(root, child, destination, key);
        await Page.updateOne(
          { _id: child._id },
          { $set: { path: childDestination, status: STATUS_RENAMING, historyTransition: { operationId: childMember.operationId, kind: 'rename' } } },
        );

        await runPageHistoryRepair(crowi, { transitions: true, minAgeMs: 0 });

        expect((await PageHistoryOperation.findById(childMember._id).lean())?.result?.status).toBe('succeeded');
        expect((await PageHistoryOperation.findOne({ command: 'subtree_rename', idempotencyKey: key }).lean())?.result?.status).toBe('succeeded');
      }
    });
  });
});

function createMemberFingerprint(pageId: Types.ObjectId, fromPath: string, toPath: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ pageId: String(pageId), fromPath, toPath }))
    .digest('hex');
}

// ---------------------------------------------------------------------------------------------
// RFC-0026 row 8b: the subtree move under the activation arm (joint operation)
// ---------------------------------------------------------------------------------------------

describe('subtree move under the activation arm (RFC-0026 M / J / E-1)', () => {
  // Local imports keep this block's fixtures apart from the history-only cases above.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const searchIndex = require('src/util/page-search-index') as typeof import('src/util/page-search-index');
  const transition = require('src/service/page-history/transition') as typeof import('src/service/page-history/transition');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, confirmationOf, planFor, randomTag, rawStub, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let root: import('src/models/page-access-policy').PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    const head = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    if (!head) throw new Error('no root policy');
    root = head;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations', 'pointeroperationgates' as never);
    await resetNonRootPolicies();
  });

  const anchorAt = async (path: string, manager: { _id: Types.ObjectId }) => {
    const id = newId();
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: id });
    await collectionOf('pages').insertOne({
      _id: id,
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: head._id,
      accessGeneration: 1,
      creator: manager._id,
      authorizationPath: path,
    });
    return { id, head };
  };
  /** An anchor with a content revision, so its history is tracked and a path or policy entry is recorded for it. */
  const trackedAnchorAt = async (path: string, manager: { _id: Types.ObjectId }) => {
    const page = await readyPage(path, manager);
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: path } });
    return { id: page._id as Types.ObjectId, head };
  };
  const pageAt = async (path: string) => collectionOf('pages').findOne({ path });

  it('AC-2: moves every real Page of the region under model authority, whoever can read it', async () => {
    const tag = randomTag();
    const top = await readyPage(`/sj-${tag}/top`, alice, { head: root });
    const nested = await anchorAt(`/sj-${tag}/top/private`, alice);
    await readyPage(`/sj-${tag}/top/private/leaf`, alice, { head: nested.head });
    await armOn('model');
    const plan = await planFor({
      command: 'subtree-rename',
      actor: alice,
      pageId: top._id,
      oldPath: null,
      newPath: `/sj-${tag}/moved`,
      includeDescendants: true,
      createRedirect: false,
      strategy: null,
    });
    expect(plan.sameScope).toBe(true);
    const outcome = await runHierarchyCommand({
      command: 'subtree-rename',
      actor: alice,
      pageId: top._id,
      newPath: `/sj-${tag}/moved`,
      includeDescendants: true,
      ...confirmationOf(plan),
    });
    expect(outcome.kind).toBe('completed');
    // Same scope: the anchor structure travels with the move.
    expect(await pageAt(`/sj-${tag}/moved`)).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
    expect(await pageAt(`/sj-${tag}/moved/private`)).toMatchObject({ effectiveAccessPolicyId: nested.head._id });
    expect(await pageAt(`/sj-${tag}/moved/private/leaf`)).toMatchObject({ effectiveAccessPolicyId: nested.head._id });
    expect(await pageAt(`/sj-${tag}/top/private/leaf`)).toBeNull();
  });

  it('AC-2: adopt-destination drops the moved anchors under the destination parent; keep-original installs the root grants as its own', async () => {
    const tag = randomTag();
    const dest = await anchorAt(`/sj-${tag}/dest`, alice);
    const top = await readyPage(`/sj-${tag}/a`, alice, { head: root });
    const nested = await trackedAnchorAt(`/sj-${tag}/a/n`, alice);
    await readyPage(`/sj-${tag}/a/n/leaf`, alice, { head: nested.head });
    await armOn('model');
    const adopt = await planFor({
      command: 'subtree-rename',
      actor: alice,
      pageId: top._id,
      oldPath: null,
      newPath: `/sj-${tag}/dest/a`,
      includeDescendants: true,
      createRedirect: false,
      strategy: 'adopt-destination',
    });
    expect(adopt.sameScope).toBe(false);
    expect(adopt.effects.find((effect) => effect.kind === 'flatten')?.visiblePageCount).toBe(1);
    const adopted = await runHierarchyCommand({
      command: 'subtree-rename',
      actor: alice,
      pageId: top._id,
      newPath: `/sj-${tag}/dest/a`,
      includeDescendants: true,
      strategy: 'adopt-destination',
      ...confirmationOf(adopt),
    });
    expect(adopted.kind).toBe('completed');
    for (const path of [`/sj-${tag}/dest/a`, `/sj-${tag}/dest/a/n`, `/sj-${tag}/dest/a/n/leaf`]) {
      expect(await pageAt(path)).toMatchObject({ effectiveAccessPolicyId: dest.head._id, accessPolicyTransition: null });
    }
    // The dropped anchor's policy row is retained (nothing collects it).
    expect(await collectionOf('pageaccesspolicies').findOne({ _id: nested.head._id })).not.toBeNull();
    // The dropped anchor's history records the removal of its own policy, from its own bindings to the destination's.
    const flattened = await collectionOf('pagehistoryevents' as never)
      .find({ page: nested.id, kind: 'access_policy_changed' })
      .toArray();
    expect(flattened).toHaveLength(1);
    const removal = flattened[0]?.payload as {
      action: string;
      operationId: string;
      before: { source: string; bindings: { principalId: string }[] };
      after: { source: string; ancestorPageId: unknown };
    };
    expect(removal).toMatchObject({ action: 'remove', before: { source: 'own' }, after: { source: 'ancestor' } });
    expect(String(removal.after.ancestorPageId)).toBe(String(dest.id));
    expect(removal.before.bindings.map((entry) => String(entry.principalId))).toEqual([String(alice._id)]);
    // The moved root was not an anchor: no policy of its own to remove, only the record that it now follows the destination.
    const topEntries = await collectionOf('pagehistoryevents' as never)
      .find({ page: top._id, kind: 'access_policy_changed' })
      .toArray();
    expect(topEntries.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ action: 'follow', cause: 'move', causePageId: String(top._id), after: expect.objectContaining({ source: 'ancestor' }) }),
    ]);

    // keep-original: /b (under the root) moves under /dest keeping the root's grants as its own new policy.
    await armOff();
    const b = await readyPage(`/sj-${tag}/b`, alice, { head: root });
    await readyPage(`/sj-${tag}/b/c`, alice, { head: root });
    const absorbed = await readyPage(`/sj-${tag}/dest/b/old`, alice, { head: dest.head });
    await armOn('model');
    const keep = await planFor({
      command: 'subtree-rename',
      actor: alice,
      pageId: b._id,
      oldPath: null,
      newPath: `/sj-${tag}/dest/b`,
      includeDescendants: true,
      createRedirect: false,
      strategy: 'keep-original',
    });
    expect(keep.publish).not.toBeNull();
    const kept = await runHierarchyCommand({
      command: 'subtree-rename',
      actor: alice,
      pageId: b._id,
      newPath: `/sj-${tag}/dest/b`,
      includeDescendants: true,
      strategy: 'keep-original',
      ...confirmationOf(keep),
    });
    expect(kept.kind).toBe('completed');
    const own = await policyModel.readPolicyByScope(crowi, { kind: 'page', anchorPageId: b._id });
    expect(own).not.toBeNull();
    expect(await pageAt(`/sj-${tag}/dest/b`)).toMatchObject({ effectiveAccessPolicyId: own?._id });
    expect(await pageAt(`/sj-${tag}/dest/b/c`)).toMatchObject({ effectiveAccessPolicyId: own?._id });
    // A destination Page that inherited the destination parent now inherits the kept anchor.
    expect(await collectionOf('pages').findOne({ _id: absorbed._id })).toMatchObject({ effectiveAccessPolicyId: own?._id, accessPolicyTransition: null });
    // The root's entry records the copy: the same bindings, from the root policy to its own.
    const [installed] = await collectionOf('pagehistoryevents' as never)
      .find({ page: b._id, kind: 'access_policy_changed' })
      .toArray();
    const payload = installed?.payload as { action: string; before: { source: string; bindings: unknown[] }; after: { source: string; bindings: unknown[] } };
    expect(payload).toMatchObject({ action: 'install', before: { source: 'root' }, after: { source: 'own' } });
    expect(payload.after.bindings).toEqual(payload.before.bindings);
    expect(payload.before.bindings.length).toBeGreaterThan(0);
  });

  it('AC-2: a single anchor moved by adopt-destination records the removal of its own policy once, also across a resume', async () => {
    const tag = randomTag();
    const destId = newId();
    const destHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], {
      kind: 'page',
      anchorPageId: destId,
    });
    await collectionOf('pages').insertOne({
      _id: destId,
      path: `/sj-${tag}/dest`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: destHead._id,
      accessGeneration: 1,
      creator: alice._id,
      authorizationPath: `/sj-${tag}/dest`,
    });
    const anchor = await trackedAnchorAt(`/sj-${tag}/a`, alice);
    await armOn('model');
    const request = {
      command: 'rename' as const,
      actor: alice,
      pageId: anchor.id,
      oldPath: null,
      newPath: `/sj-${tag}/dest/a`,
      includeDescendants: false,
      createRedirect: false,
      strategy: 'adopt-destination' as const,
    };
    const plan = await planFor(request);
    expect(plan.effects.find((effect) => effect.kind === 'flatten')?.visiblePageCount).toBe(1);
    // The release after the entry is written answers contended once: the operation stays pending and resumes.
    const exit = transition.exitJointTransition;
    jest.spyOn(transition, 'exitJointTransition').mockImplementationOnce(async () => ({ status: 'contended' }) as never);
    const key = hierarchy.hierarchyKey();
    const first = await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) });
    expect(first.kind).toBe('pending');
    jest.spyOn(transition, 'exitJointTransition').mockImplementation(exit);
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    const resumed = await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) });
    expect(resumed.kind).toBe('completed');
    expect(await pageAt(`/sj-${tag}/dest/a`)).toMatchObject({ effectiveAccessPolicyId: destHead._id, accessPolicyTransition: null });
    const entries = await collectionOf('pagehistoryevents' as never)
      .find({ page: anchor.id, kind: 'access_policy_changed' })
      .toArray();
    expect(entries).toHaveLength(1);
    const payload = entries[0]?.payload as { action: string; before: { source: string; bindings: unknown[] }; after: { source: string; bindings: unknown[] } };
    expect(payload).toMatchObject({ action: 'remove', before: { source: 'own' }, after: { source: 'ancestor' } });
    expect(payload.before.bindings).toHaveLength(1);
    expect(payload.after.bindings).toHaveLength(2);
  });

  it('AC-2: a single anchor rename re-points what it leaves behind to the source parent and what it lands over to itself', async () => {
    const tag = randomTag();
    const anchor = await anchorAt(`/sj-${tag}/a`, alice);
    const remainder = await readyPage(`/sj-${tag}/a/child`, alice, { head: anchor.head });
    const landing = await readyPage(`/sj-${tag}/b/existing`, alice, { head: root });
    await armOn('model');
    const plan = await planFor({
      command: 'rename',
      actor: alice,
      pageId: anchor.id,
      oldPath: null,
      newPath: `/sj-${tag}/b`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(plan.sameScope).toBe(true);
    expect(plan.effects).toEqual([
      { kind: 'source-remainder', visiblePageCount: 1 },
      { kind: 'destination-absorption', visiblePageCount: 1 },
      { kind: 'restore-self', visiblePageCount: 0 },
      { kind: 'flatten', visiblePageCount: 0 },
    ]);
    const outcome = await runHierarchyCommand({ command: 'rename', actor: alice, pageId: anchor.id, newPath: `/sj-${tag}/b`, ...confirmationOf(plan) });
    expect(outcome.kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: anchor.id })).toMatchObject({ path: `/sj-${tag}/b`, effectiveAccessPolicyId: anchor.head._id });
    expect(await collectionOf('pages').findOne({ _id: remainder._id })).toMatchObject({ path: `/sj-${tag}/a/child`, effectiveAccessPolicyId: root._id });
    expect(await collectionOf('pages').findOne({ _id: landing._id })).toMatchObject({ effectiveAccessPolicyId: anchor.head._id });
    // Both re-pointed Pages record what they follow now and that the anchor's move caused it; the anchor's own
    // pointer did not change, so it records no policy entry.
    const entriesOf = async (pageId: Types.ObjectId) =>
      (
        await collectionOf('pagehistoryevents' as never)
          .find({ page: pageId, kind: 'access_policy_changed' })
          .toArray()
      ).map((entry) => entry.payload);
    const anchorSide = {
      source: 'ancestor',
      ancestorPageId: String(anchor.id),
      bindings: [{ principalType: 'user', principalId: String(alice._id), level: 'manage' }],
    };
    const rootSide = { source: 'root', bindings: expect.any(Array) };
    const follow = { action: 'follow', operationId: expect.any(String), cause: 'move', causePageId: String(anchor.id) };
    expect(await entriesOf(remainder._id)).toEqual([{ ...follow, before: anchorSide, after: rootSide }]);
    expect(await entriesOf(landing._id)).toEqual([{ ...follow, before: rootSide, after: anchorSide }]);
    expect(await entriesOf(anchor.id)).toEqual([]);
  });

  it('AC-2: a re-pointed Page whose outbox is busy waits for the resume while the rest of the move is released', async () => {
    const tag = randomTag();
    const anchor = await anchorAt(`/sj-${tag}/a`, alice);
    const busy = await readyPage(`/sj-${tag}/a/busy`, alice, { head: anchor.head });
    const other = await readyPage(`/sj-${tag}/a/other`, alice, { head: anchor.head });
    // An outbox entry nothing can drain: the history command answers contended for this one Page.
    await collectionOf('pages').updateOne(
      { _id: busy._id },
      { $set: { pendingHistoryEntry: { entryId: newId(), type: 'page_event', event: { _id: newId(), kind: 'unknown' } } } },
    );
    await armOn('model');
    const request = {
      command: 'rename' as const,
      actor: alice,
      pageId: anchor.id,
      oldPath: null,
      newPath: `/sj-${tag}/b`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    };
    const plan = await planFor(request);
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) })).kind).toBe('pending');
    const entriesOf = async (pageId: Types.ObjectId) =>
      collectionOf('pagehistoryevents' as never).countDocuments({ page: pageId, kind: 'access_policy_changed' });
    expect(await collectionOf('pages').findOne({ _id: other._id })).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
    expect(await entriesOf(other._id)).toBe(1);
    expect((await collectionOf('pages').findOne({ _id: busy._id }))?.accessPolicyTransition).toBeTruthy();
    expect(await entriesOf(busy._id)).toBe(0);
    const pendingOperation = await collectionOf('authorizationoperations').findOne({ idempotencyKey: key });
    expect(pendingOperation?.progress).not.toHaveProperty('recovery');

    // The occupant is repaired away; the resend resumes and the busy Page is released with its entry, once.
    await collectionOf('pages').updateOne({ _id: busy._id }, { $set: { pendingHistoryEntry: null } });
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    expect((await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) })).kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: busy._id })).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
    expect(await entriesOf(busy._id)).toBe(1);
    expect(await entriesOf(other._id)).toBe(1);
  });

  it('AC-2: a re-pointed Page that diverged before its release is flagged for recovery, not waited on', async () => {
    const tag = randomTag();
    const anchor = await anchorAt(`/sj-${tag}/a`, alice);
    const diverged = await readyPage(`/sj-${tag}/a/child`, alice, { head: anchor.head });
    await armOn('model');
    const request = {
      command: 'rename' as const,
      actor: alice,
      pageId: anchor.id,
      oldPath: null,
      newPath: `/sj-${tag}/b`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    };
    const plan = await planFor(request);
    const events = await import('src/service/page-history/page-event-command');
    const real = events.runMarkerReleaseEventBatch;
    jest.spyOn(events, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
      // A field the marker sealed changes under the marker: the release CAS can no longer match.
      if (input.items.some((item) => item.pageId.equals(diverged._id)))
        await collectionOf('pages').updateOne({ _id: diverged._id }, { $set: { creator: newId() } });
      return real(c, input);
    });
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) })).kind).toBe('pending');
    jest.restoreAllMocks();
    const operation = await collectionOf('authorizationoperations').findOne({ idempotencyKey: key });
    expect(operation?.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: String(diverged._id) });
    expect((await collectionOf('pages').findOne({ _id: diverged._id }))?.accessPolicyTransition).toBeTruthy();
  });

  it('AC-2: a moved Page that comes to follow another anchor records it once, also across a resume', async () => {
    const tag = randomTag();
    const dest = await anchorAt(`/sj-${tag}/dest`, alice);
    const page = await readyPage(`/sj-${tag}/loose`, alice, { head: root });
    await armOn('model');
    const request = {
      command: 'rename' as const,
      actor: alice,
      pageId: page._id,
      oldPath: null,
      newPath: `/sj-${tag}/dest/loose`,
      includeDescendants: false,
      createRedirect: false,
      strategy: 'adopt-destination' as const,
    };
    const plan = await planFor(request);
    // The release after the entry is written answers contended once: the operation stays pending and resumes.
    const exit = transition.exitJointTransition;
    jest.spyOn(transition, 'exitJointTransition').mockImplementationOnce(async () => ({ status: 'contended' }) as never);
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) })).kind).toBe('pending');
    jest.spyOn(transition, 'exitJointTransition').mockImplementation(exit);
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    expect((await runHierarchyCommand({ ...request, idempotencyKey: key, ...confirmationOf(plan) })).kind).toBe('completed');
    expect(await pageAt(`/sj-${tag}/dest/loose`)).toMatchObject({ effectiveAccessPolicyId: dest.head._id, accessPolicyTransition: null });
    const entries = await collectionOf('pagehistoryevents' as never)
      .find({ page: page._id, kind: 'access_policy_changed' })
      .toArray();
    expect(entries.map((entry) => entry.payload)).toEqual([
      {
        action: 'follow',
        operationId: expect.any(String),
        cause: 'move',
        causePageId: String(page._id),
        before: { source: 'root', bindings: expect.any(Array) },
        after: { source: 'ancestor', ancestorPageId: String(dest.id), bindings: [{ principalType: 'user', principalId: String(alice._id), level: 'manage' }] },
      },
    ]);
  });

  it('AC-2: without MANAGE over a policy the move changes, nothing is written — no operation, no marker, no move', async () => {
    const tag = randomTag();
    const top = await readyPage(`/sj-${tag}/top`, bob, { head: root });
    // bob can read this nested anchor's Page (everyone reads it) but only alice manages it.
    const nestedId = newId();
    const nested = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], {
      kind: 'page',
      anchorPageId: nestedId,
    });
    await collectionOf('pages').insertOne({
      _id: nestedId,
      path: `/sj-${tag}/top/locked`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: nested._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const dest = await anchorAt(`/sj-${tag}/dest`, bob);
    await armOn('model');
    const outcome = await runHierarchyCommand({
      command: 'subtree-rename',
      actor: bob,
      pageId: top._id,
      newPath: `/sj-${tag}/dest/top`,
      includeDescendants: true,
      strategy: 'adopt-destination',
    });
    expect(outcome).toEqual({ kind: 'refused', refusal: { status: 403 } });
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
    expect(await collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await pageAt(`/sj-${tag}/top/locked`)).toMatchObject({ effectiveAccessPolicyId: nested._id });
    void dest;
  });

  it('AC-6: every Page whose pointer changes is reindexed strictly before its marker goes; a failure keeps the marker of the Page it could not index', async () => {
    const tag = randomTag();
    const anchor = await anchorAt(`/sj-${tag}/a`, alice);
    const remainder = await readyPage(`/sj-${tag}/a/child`, alice, { head: anchor.head });
    const landing = await readyPage(`/sj-${tag}/b/existing`, alice, { head: root });
    await armOn('model');
    const plan = await planFor({
      command: 'rename',
      actor: alice,
      pageId: anchor.id,
      oldPath: null,
      newPath: `/sj-${tag}/b`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    const strict = jest
      .spyOn(searchIndex, 'indexPageInSearchByIdStrict')
      .mockImplementation(async (_crowi, id) => (id === String(landing._id) ? { ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' } : { ok: true }));
    const key = hierarchy.hierarchyKey();
    const outcome = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: anchor.id,
      newPath: `/sj-${tag}/b`,
      idempotencyKey: key,
      ...confirmationOf(plan),
    });
    expect(outcome.kind).toBe('pending');
    const reindexed = new Set(strict.mock.calls.map(([, id]) => id));
    expect(reindexed.has(String(remainder._id)) || reindexed.has(String(landing._id))).toBe(true);
    // The domain is written; the Pages indexed are released, the one that was not keeps its marker.
    const marked = await collectionOf('pages')
      .find({ _id: { $in: [anchor.id, remainder._id, landing._id] }, accessPolicyTransition: { $ne: null } })
      .toArray();
    expect(marked.map((page) => String(page._id))).toEqual([String(landing._id)]);

    strict.mockImplementation(async () => ({ ok: true }));
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    const resumed = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: anchor.id,
      newPath: `/sj-${tag}/b`,
      idempotencyKey: key,
      ...confirmationOf(plan),
    });
    expect(resumed.kind).toBe('completed');
    const finalIds = new Set(strict.mock.calls.map(([, id]) => id));
    for (const id of [anchor.id, remainder._id, landing._id]) expect(finalIds.has(String(id))).toBe(true);
    expect(await collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    // Only the moved Page gets a path event; the re-pointed ones get no history of their own.
    const events = await collectionOf('pagehistoryevents')
      .find({ kind: 'page_renamed', page: { $in: [anchor.id, remainder._id, landing._id] } })
      .toArray();
    expect(events.every((event) => String(event.page) === String(anchor.id))).toBe(true);
  });

  it('AC-11: under legacy authority the existing viewer set moves; a Page the actor cannot list neither moves nor blocks; only moved Pages end with no pointer', async () => {
    const tag = randomTag();
    const top = await readyPage(`/sj-${tag}/top`, alice);
    await readyPage(`/sj-${tag}/top/mine`, alice);
    const theirs = await readyPage(`/sj-${tag}/top/theirs`, bob, { grant: 4, grantedUsers: [bob._id] });
    await collectionOf('pages').updateOne({ _id: theirs._id }, { $set: { effectiveAccessPolicyId: root._id } });
    // A redirect anyone may unlink sits at one destination: it is replaced, as the existing command does.
    await rawStub(`/sj-${tag}/moved/mine`, `/sj-${tag}/else`, { creator: alice._id });
    await armOn('legacy');
    const outcome = await runHierarchyCommand({
      command: 'subtree-rename',
      actor: alice,
      pageId: top._id,
      newPath: `/sj-${tag}/moved`,
      includeDescendants: true,
      createRedirect: true,
    });
    expect(outcome.kind).toBe('completed');
    expect(await pageAt(`/sj-${tag}/moved`)).toMatchObject({ effectiveAccessPolicyId: null, authorizationPath: `/sj-${tag}/moved` });
    expect(await pageAt(`/sj-${tag}/moved/mine`)).toMatchObject({ redirectTo: null, effectiveAccessPolicyId: null });
    // Not listed to alice: it stays where it was, with what it had.
    expect(await collectionOf('pages').findOne({ _id: theirs._id })).toMatchObject({ path: `/sj-${tag}/top/theirs`, effectiveAccessPolicyId: root._id });
    // The moved Pages left their redirects (the root with a redirect, a member without a trailing slash).
    expect(await pageAt(`/sj-${tag}/top`)).toMatchObject({ redirectTo: `/sj-${tag}/moved` });
  });
});

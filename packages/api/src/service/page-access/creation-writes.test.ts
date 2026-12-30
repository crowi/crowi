import { createHash } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { GRANT_PUBLIC } from 'src/models/page-grants';
import { systemPageCreation } from 'src/service/page-authorization-write';
import { clearCollections, collectionOf } from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import { creationFingerprint } from './hierarchy-creation';

/**
 * What the ordinary creations write, as literal values: every write to `pages` and `revisions` in order, the create
 * event among them, and the request fingerprint. A change to the shared creation chain must leave all of it as it is.
 */

const AUTHOR = new Types.ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa');
const ACTIVATION = new Types.ObjectId('bbbbbbbbbbbbbbbbbbbbbbbb');

const WRITE_METHODS = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'bulkWrite'] as const;

/** Ids are named in the order they first appear, so random ids compare by their relations. */
function normalizer() {
  const names = new Map<string, string>([
    [String(AUTHOR), '<author>'],
    [String(ACTIVATION), '<activation>'],
  ]);
  const name = (hex: string) => {
    const known = names.get(hex);
    if (known) return known;
    const next = `<id${names.size - 1}>`;
    names.set(hex, next);
    return next;
  };
  const visit = (value: unknown, key = ''): unknown => {
    if (value instanceof Types.ObjectId) return name(String(value));
    if (value instanceof Date) return '<date>';
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (typeof value === 'string') {
      // Both digests are derived from the random ids.
      if (/(fence|accessVectorDigest)$/.test(key) && /^[0-9a-f]{64}$/.test(value)) return '<digest>';
      if (key === 'historyOperationId') return '<uuid>';
      return value.replace(/[0-9a-f]{24}(?![0-9a-f])/g, (hex, offset: number) => (/[0-9a-f]/.test(value[offset - 1] ?? '') ? hex : name(hex)));
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([inner, item]) => [inner, visit(item, inner)]));
    }
    return value;
  };
  return visit;
}

async function record(run: () => Promise<unknown>): Promise<unknown[]> {
  const log: unknown[][] = [];
  const prototype = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const spies = WRITE_METHODS.map((method) => {
    const original = prototype[method];
    return jest.spyOn(prototype, method).mockImplementation(function (this: { collectionName: string }, ...args: unknown[]) {
      if (this.collectionName === 'pages' || this.collectionName === 'revisions') {
        const [first, second] = args;
        log.push([`${this.collectionName}.${method}`, structuredCloneIds(first), ...(method.startsWith('update') ? [structuredCloneIds(second)] : [])]);
      }
      return original.apply(this, args);
    });
  });
  const onCreate = () => log.push(['event:create']);
  crowi.event('Page').on('create', onCreate);
  try {
    await run();
  } finally {
    crowi.event('Page').removeListener('create', onCreate);
    for (const spy of spies) spy.mockRestore();
  }
  const normalize = normalizer();
  return log.map((entry) => entry.map((part) => normalize(part)));
}

/** The driver adds `_id` to the objects it is handed, so each argument is copied as it was sent. */
function structuredCloneIds(value: unknown): unknown {
  if (value instanceof Types.ObjectId || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(structuredCloneIds);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, structuredCloneIds(item)]),
    );
  }
  return value;
}

const sequences = async () => ({
  page: (await collectionOf('pages').findOne({}))?.historySequence,
  revisions: (await mongoose.connection.collection('revisions').find({}).toArray()).map((row) => row.historySequence),
});

/** The writes of one ordinary creation, in order. Everything that differs between the three kinds is a parameter. */
function expectedWrites(kind: { path: string; status: 'published' | 'draft'; actorKey: string; command: string; fingerprint: string; event: boolean }) {
  const receipt = {
    creationId: '<id4>',
    actorKey: kind.actorKey,
    command: kind.command,
    requestedPath: kind.path,
    fingerprint: kind.fingerprint,
    seedRevisionId: '<id1>',
    seedStageId: '<id3>',
    initialGrant: 1,
    initialGrantedUsers: ['<author>'],
    contentType: 'markdown',
    scope: { authority: 'legacy', anchorPageId: null, policyId: null, headRevision: null, authorizationEpoch: null, manifestDigest: null },
    state: 'prepared',
    lastFencedBy: null,
  };
  return [
    [
      'revisions.insertOne',
      {
        _id: '<id1>',
        page: '<id2>',
        path: kind.path,
        body: 'pinned body',
        format: 'markdown',
        contentType: 'markdown',
        type: 'snapshot',
        author: '<author>',
        createdAt: '<date>',
        meta: { codeBlockLanguages: [], mentions: [], rawSpaceLinks: [], relativeLinks: [], toc: [], wikiLinks: [] },
        renderedAst: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'pinned body' }] }] },
        rendererVersion: '2.0.1',
        authorizationStage: { id: '<id3>', pageId: '<id2>', accessVectorDigest: '<digest>' },
      },
    ],
    [
      'pages.insertOne',
      {
        __v: 0,
        _id: '<id2>',
        path: '/_crowi-internal/creation/<id2>',
        redirectTo: null,
        status: kind.status,
        grant: 1,
        grantedUsers: ['<author>'],
        creator: '<author>',
        lastUpdateUser: '<author>',
        createdAt: '<date>',
        updatedAt: '<date>',
        currentRevision: null,
        effectiveAccessPolicyId: null,
        accessGeneration: 0,
        accessPolicyTransition: {
          operationId: '<id4>',
          kind: 'creation',
          fence: '<digest>',
          sourceDigestInputs: {
            sourceGeneration: 0,
            effectiveAccessPolicyId: { present: true, value: null },
            path: '/_crowi-internal/creation/<id2>',
            status: { present: true, value: kind.status },
            creator: { present: true, value: '<author>' },
            grant: { present: true, value: 1 },
            grantedUsers: { present: true, value: ['<author>'] },
          },
        },
        creationReceipt: receipt,
        collabLifecycleVersion: 0,
        commentCount: 0,
        extended: '{}',
        yjsCheckpointAt: null,
        yjsState: null,
      },
    ],
    [
      'pages.updateOne',
      {
        _id: '<id2>',
        path: '/_crowi-internal/creation/<id2>',
        redirectTo: null,
        revision: null,
        currentRevision: null,
        historyTransition: null,
        'accessPolicyTransition.operationId': '<id4>',
        'accessPolicyTransition.kind': 'creation',
        'accessPolicyTransition.fence': '<digest>',
        accessGeneration: 0,
        'creationReceipt.creationId': '<id4>',
        'creationReceipt.state': 'prepared',
      },
      {
        $set: {
          path: kind.path,
          effectiveAccessPolicyId: null,
          authorizationPath: kind.path,
          revision: '<id1>',
          contentType: 'markdown',
          grant: 1,
          grantedUsers: ['<author>'],
          lastUpdateUser: '<author>',
          updatedAt: '<date>',
          accessGeneration: 1,
          accessPolicyTransition: null,
          'creationReceipt.state': 'published',
        },
      },
    ],
    [
      'revisions.updateOne',
      { _id: '<id1>', page: '<id2>', 'authorizationStage.id': '<id3>', 'authorizationStage.pageId': '<id2>' },
      { $unset: { authorizationStage: '' } },
    ],
    [
      'pages.findOneAndUpdate',
      {
        _id: '<id2>',
        revision: '<id1>',
        pendingHistoryEntry: null,
        $and: [
          { $or: [{ 'historyTracking.state': 'untracked' }, { 'historyTracking.state': null }] },
          { $or: [{ historySequence: 0 }, { historySequence: null }] },
        ],
      },
    ],
    ['revisions.updateOne', { _id: '<id1>', page: '<id2>', historySequence: null }, { $set: { historySequence: 1, historyOperationId: '<uuid>' } }],
    ['pages.updateOne', { _id: '<id2>', 'pendingHistoryEntry.entryId': '<id5>' }, { $unset: { pendingHistoryEntry: '' } }],
    ...(kind.event ? [['event:create']] : []),
  ];
}

const SEQUENCED_ONCE = { page: 1, revisions: [1] };

async function author() {
  const user = await crowi.model('User').findById(AUTHOR);
  if (!user) throw new Error('user missing');
  return user;
}

type Author = Awaited<ReturnType<typeof author>>;

describe('what the ordinary creations write (unchanged by the import seams)', () => {
  beforeAll(async () => {
    await Fixture.generate('User', [
      { _id: AUTHOR, name: 'Pinned Author', username: 'pinned-author', email: 'pinned-author@example.com', status: crowi.model('User').STATUS_ACTIVE },
    ]);
  });

  beforeEach(async () => {
    await enableArmsForTest('page-marker-producers');
    await crowi.model('UserActivation').collection.insertOne({ _id: ACTIVATION, userId: AUTHOR, status: 'running', createdAt: new Date() });
  });

  afterEach(async () => {
    await resetArmsForTest();
    await clearCollections('pages');
    await mongoose.connection.collection('revisions').deleteMany({});
    await crowi.model('UserActivation').collection.deleteMany({});
  });

  it('fingerprints a fixed ordinary request as it always did', () => {
    const initial = {
      grant: GRANT_PUBLIC,
      grantedUsers: [AUTHOR],
      status: 'published' as const,
      creator: AUTHOR,
      contentType: 'markdown' as const,
      format: 'markdown',
    };
    const bodyDigest = createHash('sha256').update('pinned body').digest('hex');
    expect(creationFingerprint({ command: 'pages.create', requestedPath: '/pin/normal', bodyDigest, initial })).toBe(
      '3d862e0321d94673a2aee0abbe06eb08cae404e6fe3d033d94049dd631ea46b5',
    );
  });

  it('a normal page', async () => {
    const user = await author();
    const writes = await record(() => crowi.model('Page').createPage('/pin/normal', 'pinned body', user, { creation: { kind: 'user', actorId: AUTHOR } }));
    expect(writes).toEqual(
      expectedWrites({
        path: '/pin/normal',
        status: 'published',
        actorKey: '<author>',
        command: 'pages.create',
        fingerprint: '3d862e0321d94673a2aee0abbe06eb08cae404e6fe3d033d94049dd631ea46b5',
        event: true,
      }),
    );
    expect(await sequences()).toEqual(SEQUENCED_ONCE);
  });

  it('a draft, without a create event', async () => {
    const user = await author();
    const writes = await record(() => crowi.model('Page').createDraftPage('/pin/draft', 'pinned body', user));
    expect(writes).toEqual(
      expectedWrites({
        path: '/pin/draft',
        status: 'draft',
        actorKey: '<author>',
        command: 'drafts.create',
        fingerprint: '4bd8ba274fea1b095dca3978b3de9c8746cf0f430a0c21c9ea722737b3674605',
        event: false,
      }),
    );
    expect(await sequences()).toEqual(SEQUENCED_ONCE);
  });

  it("a user's home page", async () => {
    const user = await author();
    const writes = await record(() =>
      crowi.model('Page').createPage('/user/pinned-author', 'pinned body', user, {
        creation: systemPageCreation('user-home-page', { activationId: ACTIVATION, userId: AUTHOR }),
        contentType: 'markdown',
      }),
    );
    expect(writes).toEqual(
      expectedWrites({
        path: '/user/pinned-author',
        status: 'published',
        actorKey: 'activation:<activation>',
        command: 'user-home',
        fingerprint: 'af3d8344f98a3ab8070b3b3ddbf05fd42aa820222ac86d91213779e3a322fe10',
        event: true,
      }),
    );
    expect(await sequences()).toEqual(SEQUENCED_ONCE);
  });

  it.each([
    ['a normal page', (user: Author) => crowi.model('Page').createPage('/pin/staged', 'pinned body', user, { creation: { kind: 'user', actorId: AUTHOR } })],
    ['a draft', (user: Author) => crowi.model('Page').createDraftPage('/pin/staged', 'pinned body', user)],
    [
      "a user's home page",
      (user: Author) =>
        crowi.model('Page').createPage('/user/pinned-author', 'pinned body', user, {
          creation: systemPageCreation('user-home-page', { activationId: ACTIVATION, userId: AUTHOR }),
          contentType: 'markdown',
        }),
    ],
  ])('keeps the publication of %s and still takes sequence 1 when the seed stage cannot be cleared', async (_kind, create) => {
    const user = await author();
    const prototype = mongoose.mongo.Collection.prototype;
    const original = prototype.updateOne;
    const spy = jest.spyOn(prototype, 'updateOne').mockImplementation(function (this: typeof prototype, ...args: Parameters<typeof original>) {
      const update = args[1] as { $unset?: Record<string, unknown> };
      if (this.collectionName === 'revisions' && update.$unset?.authorizationStage !== undefined) return Promise.reject(new Error('lost'));
      return original.apply(this, args);
    } as typeof original);
    try {
      await create(user);
    } finally {
      spy.mockRestore();
    }
    const revision = await mongoose.connection.collection('revisions').findOne({});
    expect(revision?.authorizationStage).toBeDefined();
    expect(await sequences()).toEqual(SEQUENCED_ONCE);
  });
});

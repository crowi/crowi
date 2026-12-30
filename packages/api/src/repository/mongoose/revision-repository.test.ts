import mongoose, { Types } from 'mongoose';

import CrowiClass from 'src/crowi';
import { createPageRevisionReadAuthorizer } from 'src/adapters/mongoose/revision-list-authorizer';
import { requireRevisionReaderSnapshot } from 'src/service/page-access/revision-reachability';
import { FEED_EXCERPT_MAX_AST_BYTES } from 'src/util/page-excerpt';
import { createRevisionListService } from 'src/service/revision-list';
import { captureNativeCalls, captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import {
  describeRevisionListRepositoryContract,
  fixtureId,
  type RevisionListContractHarness,
  type RevisionListFixture,
  revisionListFixture,
  scopeForPage,
} from 'src/test/revision-list-repository-contract';
import {
  describeRevisionDetailRepositoryContract,
  type RevisionDetailContractFixture,
  type RevisionDetailContractHarness,
  revisionDetailFixture,
} from 'src/test/revision-detail-repository-contract';
import { crowi } from 'src/test/setup';

import type { RevisionReadScope } from '../revision-repository';
import { createMongooseRevisionRepository } from './revision-repository';

const repositoryFor = () => createMongooseRevisionRepository(crowi.model('Revision'), () => requireRevisionReaderSnapshot(crowi));

const HEX_ID = /^[0-9a-f]{24}$/;
// A contract id becomes an ObjectId at the storage boundary; anything else (a deliberately bad stage id) stays as written.
const nativeId = (value: unknown): unknown => (typeof value === 'string' && HEX_ID.test(value) ? new Types.ObjectId(value) : value);

const nativeRevision = (revision: Record<string, unknown>): Record<string, unknown> => {
  const { authorizationStage, contributors, ...rest } = revision;
  const stage = authorizationStage as Record<string, unknown> | null | undefined;
  return {
    ...rest,
    _id: nativeId(revision._id),
    ...('page' in revision ? { page: nativeId(revision.page) } : {}),
    ...('author' in revision ? { author: nativeId(revision.author) } : {}),
    ...('savedBy' in revision ? { savedBy: nativeId(revision.savedBy) } : {}),
    ...(Array.isArray(contributors) ? { contributors: contributors.map(nativeId) } : {}),
    ...('authorizationStage' in revision
      ? {
          authorizationStage:
            stage && typeof stage === 'object' ? { ...stage, ...('id' in stage ? { id: nativeId(stage.id) } : {}), pageId: nativeId(stage.pageId) } : stage,
        }
      : {}),
  };
};

const seed = async (fixture: RevisionListFixture): Promise<RevisionListContractHarness> => {
  const User = crowi.model('User');
  const users = User.collection;
  const revisions = crowi.model('Revision').collection;
  const within = ([from, to]: readonly [string, string]) => ({ $gte: new Types.ObjectId(from), $lte: new Types.ObjectId(to) });
  const cleanup = async () => {
    await Promise.all([
      users.deleteMany({ _id: within(fixture.idRanges.user) as never }),
      revisions.deleteMany({ _id: within(fixture.idRanges.revision) as never }),
    ]);
  };
  await cleanup();
  await users.insertMany(fixture.users.map((user) => ({ status: User.STATUS_ACTIVE, ...user, _id: nativeId(user._id) })) as never);
  await revisions.insertMany(fixture.revisions.map(nativeRevision) as never);
  return { repository: repositoryFor(), cleanup };
};

describeRevisionListRepositoryContract('mongoose', seed);

describe('mongoose revision list query', () => {
  const fixture = revisionListFixture();
  let harness: RevisionListContractHarness;

  beforeAll(async () => {
    harness = await seed(fixture);
  });
  afterAll(() => harness.cleanup());

  it('queries reachable metadata on primary with the requested window', async () => {
    const scope = scopeForPage(fixture, fixture.reachability[0].pageId);
    const capture = captureQueries();
    const native = captureNativeCalls(['find', 'findOne']);
    try {
      const find = async (target: RevisionReadScope, window: { offset: number; limit: number }) => {
        capture.records.length = 0;
        await harness.repository.listReachable(target, window);
        return capture.records.filter((record) => record.model === 'Revision');
      };
      const finds = await find(scope, { offset: 1, limit: 2 });
      expect(finds).toHaveLength(1);
      const [first] = finds;
      expect(first.op).toBe('find');
      expect(JSON.stringify(first.filter)).toContain('authorizationStage');
      expect(readPreferenceMode(first)).toBe('primary');
      expect(first.options).toMatchObject({ skip: 1, limit: 3, sort: { historySequence: -1, createdAt: -1, _id: -1 } });
      expect(Object.keys(first.fields as Record<string, unknown>).sort()).toEqual(
        ['_id', 'author', 'contributors', 'contentType', 'createdAt', 'dateKnown', 'editVia', 'path', 'savedBy'].sort(),
      );
      // Nothing reads a Page, with related users populated or not.
      const boundary = native.calls.length;
      const withUsers = await find(scopeForPage(fixture, fixture.projection.pageId), { offset: 0, limit: 50 });
      expect(withUsers).toHaveLength(1);
      expect(native.calls.slice(boundary).filter((call) => call.collection === 'pages')).toEqual([]);
    } finally {
      capture.restore();
      native.restore();
    }
  });

  it('refuses before querying when the activation snapshot is missing', async () => {
    const unbooted = Object.create(CrowiClass.prototype);
    const repository = createMongooseRevisionRepository(crowi.model('Revision'), () => requireRevisionReaderSnapshot(unbooted));
    const capture = captureQueries();
    try {
      await expect(repository.listReachable(scopeForPage(fixture, fixture.reachability[0].pageId), { offset: 0, limit: 5 })).rejects.toThrow();
      expect(capture.records.filter((record) => record.model === 'Revision')).toEqual([]);
    } finally {
      capture.restore();
    }
  });
});

describe('mongoose revision record order', () => {
  const pageId = new Types.ObjectId();
  const revisions = () => crowi.model('Revision').collection;
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
  // Ids are built so that the same-date rows have a known id order.
  const id = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));
  const rows = [
    { _id: id(0xa1), historySequence: 3, createdAt: at(1) },
    { _id: id(0xa2), historySequence: 2, createdAt: at(9), dateKnown: false },
    { _id: id(0xa3), historySequence: 1, createdAt: at(9) },
    { _id: id(0xa4), createdAt: at(20) },
    { _id: id(0xa5), historySequence: null, createdAt: at(20) },
    { _id: id(0xa6), createdAt: at(5) },
  ];
  // Numbered rows by number (whatever their dates), then the unnumbered ones by date and id.
  const expected = [0xa1, 0xa2, 0xa3, 0xa5, 0xa4, 0xa6].map((n) => String(id(n)));
  const scope = { pageId: String(pageId), canonicalRevisionIds: [] };

  beforeAll(async () => {
    await revisions().insertMany(rows.map((row) => ({ ...row, page: pageId, path: '/record-order', body: 'b' })) as never);
  });
  afterAll(async () => {
    await revisions().deleteMany({ page: pageId });
  });

  it('lists by number before date and pages through the same order', async () => {
    const repository = repositoryFor();
    const first = await repository.listReachable(scope, { offset: 0, limit: 4 });
    const second = await repository.listReachable(scope, { offset: 4, limit: 4 });
    expect([...first.rows, ...second.rows].map((row) => row.id)).toEqual(expected);
    expect([first.hasNext, second.hasNext]).toEqual([true, false]);
    expect(first.rows.map((row) => row.dateKnown)).toEqual([undefined, false, undefined, undefined]);
  });

  it('returns a batch of ids in record order, deduplicated and complete', async () => {
    const repository = repositoryFor();
    const asked = [expected[5], expected[2], expected[0], expected[1], expected[2]];
    const found = await repository.findManyReachable(scope, asked);
    expect(found?.map((row) => row.id)).toEqual([expected[0], expected[1], expected[2], expected[5]]);
    expect(found?.map((row) => row.dateKnown)).toEqual([undefined, false, undefined, undefined]);
    expect(await repository.findManyReachable(scope, [expected[0], String(new Types.ObjectId())])).toBeNull();
  });
});

describe('mongoose revision list legacy storage shapes', () => {
  const revisions = () => crowi.model('Revision').collection;
  const base = new Date(Date.UTC(2026, 1, 1));
  const at = (seconds: number) => new Date(base.valueOf() + seconds * 1000);
  const digest = 'digest';
  const stageFor = (page: Types.ObjectId, id: unknown = new Types.ObjectId(fixtureId('d4', 1))) => ({ id, pageId: page, accessVectorDigest: digest });
  const inserted: Types.ObjectId[] = [];
  const insert = async (docs: Record<string, unknown>[]) => {
    for (const doc of docs) inserted.push(doc._id as Types.ObjectId);
    await revisions().insertMany(docs as never);
  };
  let seq = 0;
  const newId = () => new Types.ObjectId(fixtureId('f6', ++seq));
  const hex = (id: Types.ObjectId) => id.toHexString();

  afterEach(async () => {
    await revisions().deleteMany({ _id: { $in: inserted.splice(0) } });
  });

  // Each stage the legacy Mongo array matching still accepts or refuses, behind either canonical pointer.
  const arrayStages: ReadonlyArray<{ name: string; visible: boolean; stage: (page: Types.ObjectId) => unknown }> = [
    { name: 'a stage whose id array holds no ObjectId', visible: false, stage: (p) => ({ id: ['x', 1], pageId: p, accessVectorDigest: digest }) },
    { name: 'a stage whose id array holds an ObjectId', visible: true, stage: (p) => ({ id: ['x', newId()], pageId: p, accessVectorDigest: digest }) },
    {
      name: 'a stage whose pageId array holds the page',
      visible: true,
      stage: (p) => ({ id: newId(), pageId: [new Types.ObjectId(fixtureId('a1', 902)), p], accessVectorDigest: digest }),
    },
    { name: 'a stage whose digest array holds a string', visible: true, stage: (p) => ({ id: newId(), pageId: p, accessVectorDigest: [3, digest] }) },
    { name: 'a stage that is an array with one valid element', visible: true, stage: (p) => [{ id: newId(), pageId: p, accessVectorDigest: digest }] },
  ];

  it('preserves Mongo array path matching for either canonical pointer', async () => {
    for (const variant of arrayStages) {
      for (const slot of ['revision', 'currentRevision'] as const) {
        const page = newId();
        const target = newId();
        const good = newId();
        const committed = newId();
        await insert([
          { _id: committed, page, path: '/legacy', createdAt: at(1) },
          { _id: target, page, path: '/legacy', createdAt: at(2), authorizationStage: variant.stage(page) },
          { _id: good, page, path: '/legacy', createdAt: at(3), authorizationStage: stageFor(page) },
        ]);
        const pointers = slot === 'revision' ? [target, good] : [good, target];
        const scope: RevisionReadScope = { pageId: hex(page), canonicalRevisionIds: pointers.map(hex) };
        const expected = (variant.visible ? [good, target, committed] : [good, committed]).map(hex);
        for (const [offset, limit] of [
          [0, 200],
          [0, 1],
          [1, 1],
          [0, expected.length],
        ] as const) {
          const result = await repositoryFor().listReachable(scope, { offset, limit });
          expect({ variant: variant.name, slot, offset, limit, ids: result.rows.map((row) => row.id), hasNext: result.hasNext }).toEqual({
            variant: variant.name,
            slot,
            offset,
            limit,
            ids: expected.slice(offset, offset + limit),
            hasNext: expected.length > offset + limit,
          });
        }
      }
    }
  });

  it('matches an owning page array that holds the page, as Mongo does today', async () => {
    const page = newId();
    const other = newId();
    const holding = newId();
    const plain = newId();
    const foreign = newId();
    await insert([
      { _id: plain, page, path: '/legacy', createdAt: at(1) },
      { _id: holding, page: [other, page], path: '/legacy', createdAt: at(2) },
      { _id: foreign, page: [other], path: '/legacy', createdAt: at(3) },
    ]);
    const scope: RevisionReadScope = { pageId: hex(page), canonicalRevisionIds: [] };
    const all = await repositoryFor().listReachable(scope, { offset: 0, limit: 10 });
    expect(all.rows.map((row) => row.id)).toEqual([hex(holding), hex(plain)]);
    expect(all.hasNext).toBe(false);
    const first = await repositoryFor().listReachable(scope, { offset: 0, limit: 1 });
    expect(first.rows.map((row) => row.id)).toEqual([hex(holding)]);
    expect(first.hasNext).toBe(true);
  });

  it('populates related users held only by the lookahead row', async () => {
    const User = crowi.model('User');
    const user = new Types.ObjectId(fixtureId('e5', 1));
    await User.collection.deleteMany({ _id: user } as never);
    await User.collection.insertOne({
      _id: user,
      username: 'rl-lookahead',
      email: 'rl-lookahead@example.com',
      status: User.STATUS_ACTIVE,
      createdAt: at(0),
    } as never);
    try {
      const page = newId();
      await insert([
        { _id: newId(), page, path: '/legacy', createdAt: at(3) },
        { _id: newId(), page, path: '/legacy', createdAt: at(2) },
        { _id: newId(), page, path: '/legacy', createdAt: at(1), author: user, savedBy: user, contributors: [user] },
      ]);
      const capture = captureQueries();
      try {
        const result = await repositoryFor().listReachable({ pageId: hex(page), canonicalRevisionIds: [] }, { offset: 0, limit: 2 });
        expect(result.rows).toHaveLength(2);
        expect(result.hasNext).toBe(true);
        const populates = capture.records.filter((record) => record.model === 'User');
        expect(populates.length).toBeGreaterThan(0);
        expect(JSON.stringify(populates.map((record) => record.filter))).toContain(user.toHexString());
      } finally {
        capture.restore();
      }

      const failure = new Error('populate failed');
      const original = User.find.bind(User);
      const spy = jest.spyOn(User, 'find').mockImplementation(((...args: Parameters<typeof User.find>) => {
        const query = original(...args);
        query.exec = () => Promise.reject(failure);
        return query;
      }) as never);
      try {
        await expect(repositoryFor().listReachable({ pageId: hex(page), canonicalRevisionIds: [] }, { offset: 0, limit: 2 })).rejects.toBe(failure);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await User.collection.deleteMany({ _id: user } as never);
    }
  });
});

describe('mongoose revision list through the production assembly', () => {
  const fixture = revisionListFixture();
  const viewerId = new Types.ObjectId(fixtureId('e5', 0xabc));
  const shared = fixture.reachability[0];
  let harness: RevisionListContractHarness;

  beforeAll(async () => {
    harness = await seed(fixture);
    const User = crowi.model('User');
    const page = fixture.pages.find((candidate) => candidate._id === shared.pageId);
    if (!page) throw new Error('missing shared fixture page');
    await User.collection.deleteMany({ _id: viewerId } as never);
    await User.collection.insertOne({
      _id: viewerId,
      username: 'rl-viewer',
      email: 'rl-viewer@example.com',
      status: User.STATUS_ACTIVE,
      createdAt: new Date(),
    } as never);
    await crowi.model('Page').collection.deleteMany({ _id: new Types.ObjectId(page._id) } as never);
    await crowi.model('Page').collection.insertOne({
      _id: new Types.ObjectId(page._id),
      path: page.path,
      revision: nativeId(page.revision),
      currentRevision: nativeId(page.currentRevision),
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: viewerId,
      grantedUsers: [viewerId],
    } as never);
  });
  afterAll(async () => {
    await crowi.model('Page').collection.deleteMany({ _id: new Types.ObjectId(shared.pageId) } as never);
    await crowi.model('User').collection.deleteMany({ _id: viewerId } as never);
    await harness.cleanup();
  });

  it('lists through the production assembly with both canonical staged rows and without orphan stages', async () => {
    // The same assembly `buildHonoApp` makes.
    const listRevisions = createRevisionListService({
      authorizer: createPageRevisionReadAuthorizer(crowi),
      revisions: createMongooseRevisionRepository(crowi.model('Revision'), () => requireRevisionReaderSnapshot(crowi)),
    });
    const windows = [];
    for (const offset of [0, 2, 4]) {
      const result = await listRevisions({ pageId: shared.pageId, actorId: viewerId.toHexString(), offset, limit: 2 });
      if (result.kind !== 'ok') throw new Error('expected the page to be listed');
      windows.push({ ids: result.rows.map((row) => row.id), next: result.pager.next });
    }
    expect(windows).toEqual([
      { ids: shared.visible.slice(0, 2), next: 2 },
      { ids: shared.visible.slice(2, 4), next: 4 },
      { ids: shared.visible.slice(4), next: null },
    ]);
  });
});

const seedRevisionDetail = async (fixture: RevisionDetailContractFixture): Promise<RevisionDetailContractHarness> => {
  const User = crowi.model('User');
  const users = User.collection;
  const revisions = crowi.model('Revision').collection;
  const within = ([from, to]: readonly [string, string]) => ({ $gte: new Types.ObjectId(from), $lte: new Types.ObjectId(to) });
  const cleanup = async () => {
    await Promise.all([
      users.deleteMany({ _id: within(fixture.idRanges.user) as never }),
      revisions.deleteMany({ _id: within(fixture.idRanges.revision) as never }),
    ]);
  };
  await cleanup();
  await users.insertMany(fixture.users.map((user) => ({ ...user, _id: nativeId(user._id) })) as never);
  await revisions.insertMany(fixture.revisions.map(nativeRevision) as never);
  return { repository: repositoryFor(), cleanup };
};

describeRevisionDetailRepositoryContract('mongoose', seedRevisionDetail);

describe('mongoose revision detail queries', () => {
  const fixture = revisionDetailFixture();
  let harness: RevisionDetailContractHarness;

  beforeAll(async () => {
    harness = await seedRevisionDetail(fixture);
  });
  afterAll(() => harness.cleanup());

  it('reads owner and reachable detail with bounded primary queries', async () => {
    const capture = captureQueries();
    const native = captureNativeCalls(['find', 'findOne']);
    try {
      const { ids, scope, pageId } = fixture;
      await harness.repository.findOwnerPageId([ids.committed, ids.canonicalA]);
      const ownerFinds = native.calls.filter((call) => call.collection === 'revisions');
      expect(ownerFinds).toHaveLength(1);
      expect(JSON.stringify(ownerFinds[0])).toContain('authorizationStage');
      expect(capture.records.filter((record) => record.model === 'Revision')).toEqual([]);

      await harness.repository.findReachable(scope, ids.canonicalB);
      await harness.repository.findManyReachable(scope, [ids.committed, ids.tieLow, ids.committed]);
      const reads = capture.records.filter((record) => record.model === 'Revision');
      expect(reads.map((record) => record.op)).toEqual(['findOne', 'find']);
      for (const read of reads) {
        expect(readPreferenceMode(read)).toBe('primary');
        expect(JSON.stringify(read.filter)).toContain(pageId);
        expect(JSON.stringify(read.filter)).toContain('authorizationStage');
      }
      expect(reads[1].options).toMatchObject({ sort: { historySequence: -1, createdAt: -1, _id: -1 } });
      expect(JSON.stringify(reads[1].filter)).toContain(ids.tieLow);
      expect(native.calls.filter((call) => call.collection === 'pages')).toEqual([]);
    } finally {
      capture.restore();
      native.restore();
    }
  });

  it('refuses detail reads without snapshot and sanitizes query failures', async () => {
    const { ids, scope } = fixture;
    const unbooted = Object.create(CrowiClass.prototype);
    const refusing = createMongooseRevisionRepository(crowi.model('Revision'), () => requireRevisionReaderSnapshot(unbooted));
    const capture = captureQueries();
    const native = captureNativeCalls(['find', 'findOne']);
    try {
      await expect(refusing.findOwnerPageId([ids.committed])).rejects.toThrow();
      await expect(refusing.findReachable(scope, ids.committed)).rejects.toThrow();
      await expect(refusing.findManyReachable(scope, [ids.committed])).rejects.toThrow();
      expect(capture.records.filter((record) => record.model === 'Revision')).toEqual([]);
      expect(native.calls).toEqual([]);
    } finally {
      capture.restore();
      native.restore();
    }

    const secret = 'mongo driver secret detail';
    const spies = [
      jest.spyOn(crowi.model('Revision').collection, 'find').mockImplementation(() => {
        throw new Error(secret);
      }),
      jest.spyOn(crowi.model('Revision'), 'findOne').mockImplementation((() => {
        throw new Error(secret);
      }) as never),
      jest.spyOn(crowi.model('Revision'), 'find').mockImplementation((() => {
        throw new Error(secret);
      }) as never),
    ];
    try {
      const failures = await Promise.allSettled([
        harness.repository.findOwnerPageId([ids.committed]),
        harness.repository.findReachable(scope, ids.committed),
        harness.repository.findManyReachable(scope, [ids.committed]),
      ]);
      for (const failure of failures) {
        expect(failure.status).toBe('rejected');
        expect(String((failure as PromiseRejectedResult).reason?.message ?? '')).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('preserves native owner and Mongo legacy reachability matching', async () => {
    const revisions = crowi.model('Revision').collection;
    const page = new Types.ObjectId(fixtureId('a5', 700));
    const other = new Types.ObjectId(fixtureId('a5', 701));
    const mk = (n: number) => new Types.ObjectId(fixtureId('b5', 700 + n));
    const stageOf = (id: unknown) => ({ id, pageId: page, accessVectorDigest: 'digest' });
    const docs = [
      { _id: mk(1), page, path: '/d/1', body: 'a', createdAt: new Date(1000) },
      { _id: mk(2), page: null, path: '/d/2', body: 'b', createdAt: new Date(2000) },
      { _id: mk(3), page: String(page), path: '/d/3', body: 'c', createdAt: new Date(3000) },
      { _id: mk(4), page: [page], path: '/d/4', body: 'd', createdAt: new Date(4000) },
      { _id: mk(5), page, path: '/d/5', body: 'e', createdAt: new Date(5000), authorizationStage: stageOf([new Types.ObjectId(), 'x']) },
      { _id: mk(6), page: other, path: '/d/6', body: 'f', createdAt: new Date(6000) },
    ];
    await revisions.insertMany(docs as never);
    try {
      const repository = repositoryFor();
      const hex = (n: number) => mk(n).toHexString();
      expect(await repository.findOwnerPageId([hex(1)])).toBe(page.toHexString());
      for (const n of [2, 3, 4]) expect(await repository.findOwnerPageId([hex(n)])).toBeNull();
      expect(await repository.findOwnerPageId([hex(1), hex(6)])).toBeNull();
      const scope = { pageId: page.toHexString(), canonicalRevisionIds: [hex(5)] };
      // Same answer as the surviving helper over the same ids and evidence: an array stage with an ObjectId still matches.
      expect((await repository.findReachable(scope, hex(5)))?.id).toBe(hex(5));
      expect(await repository.findReachable(scope, hex(6))).toBeNull();
      expect((await repository.findManyReachable(scope, [hex(1), hex(5)]))?.map((row) => row.id)).toEqual([hex(5), hex(1)]);
    } finally {
      await revisions.deleteMany({ _id: { $in: docs.map((doc) => doc._id) } });
    }
  });
});

describe('mongoose revision render sources', () => {
  const { calculateObjectSize } = mongoose.mongo.BSON;
  /** An AST whose BSON size is exactly `bytes`. */
  const astOf = (bytes: number) => {
    const ast = { type: 'root', children: [{ type: 'text', value: '' }] };
    ast.children[0].value = 'a'.repeat(bytes - calculateObjectSize(ast));
    return ast;
  };
  const ids = [0, 1, 2].map(() => new Types.ObjectId());
  const [atLimit, overLimit, withoutAst] = ids;

  beforeAll(async () => {
    await crowi.model('Revision').collection.insertMany([
      { _id: atLimit, path: '/render-sources/at', body: 'b', contentType: 'markdown', rendererVersion: 'v1', renderedAst: astOf(FEED_EXCERPT_MAX_AST_BYTES) },
      { _id: overLimit, path: '/render-sources/over', body: 'b', renderedAst: astOf(FEED_EXCERPT_MAX_AST_BYTES + 1) },
      { _id: withoutAst, path: '/render-sources/none', body: 'b' },
    ]);
  });
  afterAll(async () => {
    await crowi.model('Revision').collection.deleteMany({ _id: { $in: ids } });
  });

  it('returns only the revisions whose AST is within the byte limit, without the body', async () => {
    const found = await repositoryFor().findRenderSources(ids.map((id) => id.toHexString()));
    expect(found).toEqual([{ id: atLimit.toHexString(), contentType: 'markdown', rendererVersion: 'v1', renderedAst: expect.anything() }]);
    expect(found[0]).not.toHaveProperty('body');
  });
});

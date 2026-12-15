import CrowiClass from 'src/crowi';
import { requireRevisionReaderSnapshot } from 'src/service/page-access/revision-reachability';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import { captureNativeCalls, captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  describeRevisionListRepositoryContract,
  type RevisionListContractHarness,
  type RevisionListFixture,
  revisionListFixture,
} from 'src/test/revision-list-repository-contract';
import { createMongooseRevisionListRepository } from './mongoose-revision-list';

const authorizeFor = () =>
  createMongooseRevisionListRepository(
    crowi.model('Revision'),
    (pageId, actorId) => authorizeRevisionPage(crowi, pageId, actorId, 'read', { lifecycle: 'any' }),
    () => requireRevisionReaderSnapshot(crowi),
  );

const seed = async (fixture: RevisionListFixture): Promise<RevisionListContractHarness> => {
  const User = crowi.model('User');
  const users = User.collection;
  const pages = crowi.model('Page').collection;
  const revisions = crowi.model('Revision').collection;
  const within = ([from, to]: readonly [unknown, unknown]) => ({ $gte: from, $lte: to });
  const cleanup = async () => {
    await Promise.all([
      users.deleteMany({ _id: within(fixture.idRanges.user) as never }),
      pages.deleteMany({ _id: within(fixture.idRanges.page) as never }),
      revisions.deleteMany({ _id: within(fixture.idRanges.revision) as never }),
    ]);
  };
  await cleanup();
  await users.insertMany(fixture.users.map((user) => ({ status: User.STATUS_ACTIVE, ...user })) as never);
  await pages.insertMany(
    fixture.pages.map((page) => ({
      ...page,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: fixture.actorId,
      grantedUsers: [fixture.actorId],
    })) as never,
  );
  await revisions.insertMany(fixture.revisions as never);
  return { authorize: authorizeFor(), cleanup };
};

describeRevisionListRepositoryContract('mongoose', seed);

describe('mongoose revision list query', () => {
  const fixture = revisionListFixture();
  let harness: RevisionListContractHarness;

  beforeAll(async () => {
    harness = await seed(fixture);
  });
  afterAll(() => harness.cleanup());

  const allowed = async (pageId: { toString(): string }) => {
    const result = await harness.authorize({ pageId: pageId.toString(), actorId: fixture.actorId.toString() });
    if (result.kind !== 'allowed') throw new Error('expected an allowed page');
    return result.repository;
  };

  it('queries reachable metadata on primary with the requested window', async () => {
    const scenario = fixture.reachability[0];
    const capture = captureQueries();
    const native = captureNativeCalls(['find', 'findOne']);
    try {
      const repository = await allowed(scenario.pageId);
      const boundary = native.calls.length;
      capture.records.length = 0;
      await repository.listReachableRevisions({ offset: 1, limit: 2 });
      const finds = capture.records.filter((record) => record.model === 'Revision');
      expect(finds).toHaveLength(1);
      const [find] = finds;
      expect(find.op).toBe('find');
      expect(JSON.stringify(find.filter)).toContain('authorizationStage');
      expect(readPreferenceMode(find)).toBe('primary');
      expect(find.options).toMatchObject({ skip: 1, limit: 3, sort: { createdAt: -1, _id: -1 } });
      // Nothing after the authorization decision reads a Page, with related users populated or not.
      expect(native.calls.slice(boundary).filter((call) => call.collection === 'pages')).toEqual([]);
      const withUsers = await allowed(fixture.projection.pageId);
      const boundaryWithUsers = native.calls.length;
      await withUsers.listReachableRevisions({ offset: 0, limit: 50 });
      expect(native.calls.slice(boundaryWithUsers).filter((call) => call.collection === 'pages')).toEqual([]);
    } finally {
      capture.restore();
      native.restore();
    }
  });

  it('refuses before querying when the activation snapshot is missing', async () => {
    const unbooted = Object.create(CrowiClass.prototype);
    const authorize = createMongooseRevisionListRepository(
      crowi.model('Revision'),
      (pageId, actorId) => authorizeRevisionPage(crowi, pageId, actorId, 'read', { lifecycle: 'any' }),
      () => requireRevisionReaderSnapshot(unbooted),
    );
    const result = await authorize({ pageId: fixture.reachability[0].pageId.toString(), actorId: fixture.actorId.toString() });
    if (result.kind !== 'allowed') throw new Error('expected an allowed page');
    const capture = captureQueries();
    try {
      await expect(result.repository.listReachableRevisions({ offset: 0, limit: 5 })).rejects.toThrow();
      expect(capture.records.filter((record) => record.model === 'Revision')).toEqual([]);
    } finally {
      capture.restore();
    }
  });
});

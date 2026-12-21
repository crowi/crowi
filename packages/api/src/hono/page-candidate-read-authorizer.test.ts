import { Types } from 'mongoose';

import { createMongooseBookmarkRepository } from 'src/repository/mongoose/bookmark-repository';
import * as evaluator from 'src/service/page-authorization-evaluator';
import * as readAdapter from 'src/service/page-authorization-read';
import { binding, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { createBookmarkCandidateReadAuthorizer } from './page-candidate-read-authorizer';

const ROOT = '/bm-auth';
const WINDOW = { limit: 50, offset: 0 } as const;

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

describe('bookmark candidate read authorizer', () => {
  let owner: Seeded;
  let reader: Seeded;
  let outsider: Seeded;
  const pages: Record<string, string> = {};

  beforeAll(async () => {
    owner = await createTestUser({ name: 'BA Owner', username: 'baOwner', email: 'ba-owner@example.com' });
    reader = await createTestUser({ name: 'BA Reader', username: 'baReader', email: 'ba-reader@example.com' });
    outsider = await createTestUser({ name: 'BA Outsider', username: 'baOutsider', email: 'ba-outsider@example.com' });
    const Page = crowi.model('Page');
    const role = await makeRole(crowi);
    await joinRole(crowi, role, reader.user._id);
    const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', owner.user._id, 'manage')], {
      kind: 'page',
      anchorPageId: new Types.ObjectId(),
    });
    const make = async (name: string, options: Parameters<typeof hierarchy.readyPage>[2] = {}) => {
      pages[name] = String((await hierarchy.readyPage(`${ROOT}/${name}`, owner.user, options))._id);
    };
    await make('public');
    await make('trash', { status: 'deleted' });
    await make('private', { grant: Page.GRANT_OWNER });
    await make('draft', { status: 'draft' });
    await make('policy', { head });
    await hierarchy.rawStub(`${ROOT}/stub`, `${ROOT}/public`, { creator: owner.user._id });
    pages.stub = String((await collectionOf('pages').findOne({ path: `${ROOT}/stub` }))?._id);
    pages.missing = String(new Types.ObjectId());
    const names = ['public', 'trash', 'private', 'draft', 'policy', 'stub', 'missing'];
    for (const [index, name] of names.entries()) {
      await collectionOf('bookmarks').insertOne({
        page: new Types.ObjectId(pages[name]),
        user: owner.user._id,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      });
    }
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: `^${ROOT}` } });
    await collectionOf('bookmarks').deleteMany({ user: owner.user._id });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
  });

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    try {
      return await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
    } finally {
      evaluator.setRequestAuthorityForTests(crowi, null);
    }
  };
  const asLegacy = <T>(fn: () => Promise<T>) => cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, fn);

  const build = () => {
    const repository = createMongooseBookmarkRepository(crowi.model('Bookmark'));
    return { repository, authorize: createBookmarkCandidateReadAuthorizer(crowi, repository.candidateStorage) };
  };
  const locate = (repository: ReturnType<typeof build>['repository']) => repository.locateWindowByUser({ ownerId: String(owner.user._id), window: WINDOW });
  const idsOf = (seeded: Seeded) => String(seeded.user._id);

  // The model's own batch is the standard: the same page-scoped read, applied by the legacy compatibility path.
  const populated = async (viewer: Seeded): Promise<string[]> => {
    const Bookmark = crowi.model('Bookmark');
    const stored = await Bookmark.find({ user: owner.user._id }).sort({ createdAt: -1 }).exec();
    const kept = await Bookmark.populatePage(stored, viewer.user);
    return kept.map((bookmark) => String((bookmark.page as { _id: Types.ObjectId })._id));
  };

  it.each([
    ['legacy', asLegacy],
    ['model', asModel],
  ] as const)('keeps the Pages the old populatePage keeps, for every viewer, under %s authority', async (_name, run) => {
    await run(async () => {
      for (const viewer of [owner, reader, outsider]) {
        const { repository, authorize } = build();
        const allowed = await authorize.authorizeCandidates(idsOf(viewer), await locate(repository));
        expect(allowed.map(({ pageId }) => pageId)).toEqual(await populated(viewer));
      }
    });
  });

  it('lets the owner read their own trash and public Page, and hides another actor’s draft, a stub and a missing Page', async () => {
    await asLegacy(async () => {
      const { repository, authorize } = build();
      const ownerIds = (await authorize.authorizeCandidates(idsOf(owner), await locate(repository))).map(({ pageId }) => pageId);
      expect(ownerIds).toEqual(expect.arrayContaining([pages.public, pages.trash]));
      expect(ownerIds).not.toContain(pages.stub);
      expect(ownerIds).not.toContain(pages.missing);
      const outsiderIds = (await authorize.authorizeCandidates(idsOf(outsider), await locate(repository))).map(({ pageId }) => pageId);
      expect(outsiderIds).not.toContain(pages.private);
      expect(outsiderIds).not.toContain(pages.draft);
    });
  });

  it('decides once for the actor over the candidates’ own documents, returns the very objects in order, and marks only the allowed', async () => {
    await asModel(async () => {
      const { repository, authorize } = build();
      const candidates = await locate(repository);
      const spy = jest.spyOn(readAdapter, 'authorizeCandidatePagesRead');
      const allowed = await authorize.authorizeCandidates(idsOf(reader), candidates);
      expect(spy).toHaveBeenCalledTimes(1);
      const [, givenPages, actor] = spy.mock.calls[0];
      expect(String(actor)).toBe(idsOf(reader));
      expect(givenPages).toEqual(candidates.map((candidate) => repository.candidateStorage.getPage(candidate)));
      allowed.forEach((candidate, index) => expect(candidate).toBe(candidates.filter((c) => allowed.includes(c))[index]));
      const rows = await repository.completeReadable(candidates);
      expect(rows.map((row) => row.page.id)).toEqual(allowed.map(({ pageId }) => pageId).filter((id) => rows.some((row) => row.page.id === id)));
      expect(rows.length).toBeLessThanOrEqual(allowed.length);
      // A candidate that was not allowed was never marked, so completing it yields nothing.
      const denied = candidates.filter((candidate) => !allowed.includes(candidate));
      expect(denied.length).toBeGreaterThan(0);
      expect(await repository.completeReadable(denied)).toEqual([]);
    });
  });

  it('resolves nothing for no candidates and for a window whose Pages are all missing', async () => {
    await asModel(async () => {
      const { authorize } = build();
      const resolve = jest.spyOn(evaluator, 'resolveModelAccessContext');
      expect(await authorize.authorizeCandidates(idsOf(reader), [])).toEqual([]);
      const dangling = createMongooseBookmarkRepository(crowi.model('Bookmark'));
      const none = await dangling.locateWindowByUser({ ownerId: String(outsider.user._id), window: WINDOW });
      expect(await createBookmarkCandidateReadAuthorizer(crowi, dangling.candidateStorage).authorizeCandidates(idsOf(reader), none)).toEqual([]);
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  it('hides everything for an explicit denial, throws for an unstable resolution, and lets a failure through', async () => {
    await asModel(async () => {
      const { repository, authorize } = build();
      const candidates = await locate(repository);
      const resolve = jest.spyOn(evaluator, 'resolveModelAccessContext');
      resolve.mockResolvedValue({ kind: 'denied' } as never);
      expect(await authorize.authorizeCandidates(idsOf(reader), candidates)).toEqual([]);
      resolve.mockResolvedValue({ kind: 'unstable' } as never);
      await expect(authorize.authorizeCandidates(idsOf(reader), candidates)).rejects.toThrow();
      resolve.mockRejectedValue(new Error('boom'));
      await expect(authorize.authorizeCandidates(idsOf(reader), candidates)).rejects.toThrow('boom');
    });
  });

  it('throws for a candidate it did not hand out', async () => {
    const { authorize } = build();
    await expect(authorize.authorizeCandidates(idsOf(reader), [{ pageId: pages.public }])).rejects.toThrow();
  });
});

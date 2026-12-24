import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import { clearCollections, collectionOf, hexOf, insertRawPage, makeUser, newId, claimWithKey } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { isDraftHiddenFrom } from 'src/util/ts-rest-helpers';
import * as pageModule from './page';
import {
  creatorPageListMatch,
  isDraftStatusHiddenFrom,
  isLegacyPageGrantedFor,
  readStartWithPageListMatch,
  startWithPageListMatch,
  visiblePageGrantOr,
  visiblePageStatusOr,
} from './page-visibility';
import * as visibility from './page-visibility';

const SRC = path.resolve(__dirname, '..');
const read = (relative: string): string => fs.readFileSync(path.join(SRC, relative), 'utf8');

/** Source with comments removed, so a word in a doc comment never counts as a call. */
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const sliceBetween = (source: string, start: RegExp, end: RegExp): string => {
  const from = source.search(start);
  if (from < 0) throw new Error(`start marker not found: ${start}`);
  const rest = source.slice(from + 1);
  const to = rest.search(end);
  return source.slice(from, to < 0 ? undefined : from + 1 + to);
};

const idOf = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));

describe('page-visibility', () => {
  describe('draft helper', () => {
    // status, creator, viewer, expected hidden
    const matrix: [string, unknown, unknown, unknown, boolean][] = [
      ['published', 'published', idOf(1), idOf(2), false],
      ['legacy null status', null, idOf(1), idOf(2), false],
      ['deleted', 'deleted', idOf(1), idOf(2), false],
      ['own draft', 'draft', idOf(1), idOf(1), false],
      ['foreign draft', 'draft', idOf(1), idOf(2), true],
      ['draft without creator', 'draft', null, idOf(2), true],
      ['draft with undefined creator', 'draft', undefined, idOf(2), true],
      ['draft without viewer', 'draft', idOf(1), null, true],
      ['draft with neither', 'draft', undefined, undefined, true],
      ['draft with string ids', 'draft', idOf(1).toHexString(), idOf(1), false],
    ];

    describe('D-8 の古いsource gate更新とshared draft rule維持', () => {
      describe('covers published own draft foreign draft and missing creator or viewer through one leaf decision matrix across every production boundary', () => {
        it('D-8 の古いsource gate更新とshared draft rule維持', async () => {
          for (const [label, status, creator, viewer, hidden] of matrix) {
            expect({ label, hidden: isDraftStatusHiddenFrom(status as never, creator as never, viewer as never) }).toEqual({ label, hidden });
            // The ts-rest wrapper extracts ids from documents and must give the same answer.
            const page = { status, creator } as never;
            expect({ label, wrapper: isDraftHiddenFrom(page, viewer == null ? null : ({ _id: viewer } as never)) }).toEqual({ label, wrapper: hidden });
          }

          // The model's by-id / by-path reads fall through the same helper: a creator-less draft is hidden, not a TypeError.
          const Page = crowi.model('Page');
          const owner = await makeUser(crowi);
          const viewer = await makeUser(crowi);
          const ownDraft = await insertRawPage({ status: 'draft', grant: 1, creator: owner._id, path: '/vis/own' });
          const creatorless = await insertRawPage({ status: 'draft', grant: 2, path: '/vis/orphan' });
          const notFound = { name: 'Crowi:Page:NotFound' };

          await expect(Page.findPageByIdAndGrantedUser(ownDraft, owner)).resolves.toBeDefined();
          await expect(Page.findPageByIdAndGrantedUser(ownDraft, viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPageByIdAndGrantedUser(creatorless, viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPageByIdForReentry(ownDraft, viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPageByIdForReentry(creatorless, viewer)).rejects.toMatchObject(notFound);
          await expect(claimWithKey(crowi, ownDraft, viewer)).rejects.toMatchObject(notFound);
          await expect(claimWithKey(crowi, creatorless, viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPage('/vis/own', viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPage('/vis/orphan', viewer)).rejects.toMatchObject(notFound);
          await expect(Page.findPage('/vis/own', owner)).resolves.toBeDefined();
          await clearCollections('pages');
        });
      });

      describe('routes every authenticated point read through the read adapter and answers a read without a viewer as not found', () => {
        it('D-8 の古いsource gate更新とshared draft rule維持', () => {
          const pageSource = stripComments(read('models/page.ts'));
          const decides = (body: string, call: string) => ({ adapter: body.includes(call), legacy: /isGrantedFor\(|isCreator\(/.test(body) });
          for (const name of ['findPageByIdAndGrantedUser', 'findPage']) {
            const body = sliceBetween(pageSource, new RegExp(`pageSchema\\.statics\\.${name} = async function`), /pageSchema\.statics\.\w+ = /);
            expect({ name, ...decides(body, 'authorizeLocatedPageRead(') }).toEqual({ name, adapter: true, legacy: false });
          }
          const reentry = sliceBetween(pageSource, /pageSchema\.statics\.findPageByIdForReentry = async function/, /pageSchema\.statics\.\w+ = /);
          expect(decides(reentry, 'authorizeFetchedPage(')).toEqual({ adapter: true, legacy: false });
          const rowRead = sliceBetween(pageSource, /pageSchema\.statics\.authorizePageReadById = async function/, /pageSchema\.statics\.\w+ = /);
          expect(decides(rowRead, 'authorizeFetchedPage(')).toEqual({ adapter: true, legacy: false });
          // The one shared decision: an id and a current-version path are decided as a fetched Page, a named Revision as version evidence.
          const authorizeLocated = sliceBetween(pageSource, /pageSchema\.statics\.authorizeLocatedPageRead = async function/, /pageSchema\.statics\.\w+ = /);
          expect({ ...decides(authorizeLocated, 'authorizeFetchedPage('), revision: authorizeLocated.includes('authorizeRevisionPage(') }).toEqual({
            adapter: true,
            legacy: false,
            revision: true,
          });
          // The shared-link entry hands its whole authenticated branch to the claim operation, which decides through the facade.
          const sharedLink = sliceBetween(pageSource, /pageSchema\.statics\.findPageByIdForSharedLinkAccess = async function/, /pageSchema\.statics\.\w+ = /);
          expect({ delegates: sharedLink.includes('runClaimChangeOperation('), legacy: /isGrantedFor\(|isCreator\(/.test(sharedLink) }).toEqual({
            delegates: true,
            legacy: false,
          });
          // Without a viewer, every point-read static refuses before it reads anything.
          for (const name of ['findPageByIdAndGrantedUser', 'authorizePageReadById', 'findPageByIdForReentry', 'findPageByIdForSharedLinkAccess', 'findPage']) {
            const body = sliceBetween(pageSource, new RegExp(`pageSchema\\.statics\\.${name} = async function`), /pageSchema\.statics\.\w+ = /);
            expect({ name, refuses: /\{\s*if \(!userData\) throw pageNotFoundError\(\);/.test(body) }).toEqual({ name, refuses: true });
          }

          const revisionOwner = sliceBetween(stripComments(read('util/ts-rest-helpers.ts')), /export const resolveGrantedRevisionOwner/, /$^/);
          expect(revisionOwner).toContain('authorizePageRead(crowi, page');
          expect(revisionOwner).not.toMatch(/isGrantedFor\(|isDraftHiddenFrom\(/);

          const comment = stripComments(read('hono/handlers/comment.ts'));
          const listBranch = sliceBetween(comment, /listCommentsRoute, async/, /addCommentRoute, async/);
          expect(listBranch).toContain('handlePageComments(');
          expect(listBranch).not.toMatch(/loadGrantedPage\(|loadReadablePageRow\(/);
          const readAuthorizer = stripComments(read('adapters/mongoose/page-read-authorizer.ts'));
          expect(readAuthorizer).toContain('Page.authorizePageReadById(');
          expect(readAuthorizer).toContain('Page.findPageByIdAndGrantedUser(');
          expect(readAuthorizer).toContain('Page.authorizeLocatedPageRead(');

          // The related reads are delegated to the injected handlers: no direct model read or grant check in the routes.
          const presence = stripComments(read('hono/handlers/presence.ts'));
          expect(presence).not.toMatch(/model\('(Like|Activity|User)'\)/);
          expect(sliceBetween(presence, /getLikersRoute, async/, /$^/)).toContain('handleLikers(');
          const pageRoutes = stripComments(read('hono/handlers/page.ts'));
          for (const [from, to, handler, forbidden] of [
            [/getSeenUsersRoute, async/, /likePageRoute, async/, 'handleSeenUsers(', 'Seen.findByPageId'],
            [/getWatchStatusRoute, async/, /setWatchStatusRoute, async/, 'handleWatchStatus(', 'Watcher.findByUserIdAndTargetId'],
          ] as const) {
            const route = sliceBetween(pageRoutes, from, to);
            expect({
              handler,
              delegates: route.includes(handler),
              loads: /loadGrantedPage\(|loadReadablePageRow\(/.test(route),
              reads: route.includes(forbidden),
            }).toEqual({
              handler,
              delegates: true,
              loads: false,
              reads: false,
            });
          }
          // The direct view is one call into the injected helper: the route reads no Page and decides no grant.
          const viewRoute = sliceBetween(pageRoutes, /\.openapi\(getPageRoute, async/, /listPagesRoute, async/);
          expect({ delegates: viewRoute.includes('handlePageView('), reads: /Page\.find|authorizePageRead\(|isGrantedFor\(/.test(viewRoute) }).toEqual({
            delegates: true,
            reads: false,
          });
          // The sidebar and the page-name completion are one call into their services: no Page read, authorization or access projection in the route.
          const childrenBranch = sliceBetween(pageRoutes, /listPageChildrenRoute, async/, /createPageRoute, async/);
          expect({
            delegates: childrenBranch.includes('handlePageChildren(') && childrenBranch.includes('reads.listPageChildren'),
            direct: /Page\.find|crowi\.model\(|readViewer\(|authorizePageRead\(|projectViewerCallerAccess\(|findChildSegments|DECISION_PAGE_FIELDS/.test(
              childrenBranch,
            ),
          }).toEqual({ delegates: true, direct: false });
          const autocompleteRoutes = stripComments(read('hono/handlers/autocomplete.ts'));
          const completionBranch = sliceBetween(autocompleteRoutes, /autocompletePagesRoute, async/, /$^/);
          expect({
            delegates: completionBranch.includes('handlePageAutocomplete(') && completionBranch.includes('autocompletePages'),
            direct: /Page\.find|model\('Page'\)|readViewer\(|authorizePageRead\(|scoreCandidate\(/.test(completionBranch),
          }).toEqual({ delegates: true, direct: false });
          const deleteBranch = sliceBetween(comment, /deleteCommentRoute, async/, /$^/);
          expect({
            delegates: deleteBranch.includes('handleDeletePageComment(') && deleteBranch.includes('writes.deletePageComment'),
            direct: /Page\.find|authorizePageMutation\(|Comment\.findOne\(|isGrantedFor\(/.test(deleteBranch),
          }).toEqual({ delegates: true, direct: false });
          const deleteAuthorizer = stripComments(read('adapters/mongoose/page-comment-authorizer.ts'));
          expect(deleteAuthorizer).toContain('Page.findPageByIdAndGrantedUser(');
          expect(deleteAuthorizer).toContain('authorizePageMutation(');
          expect(comment).not.toMatch(/isGrantedFor\(|isDraftHiddenFrom\(/);

          // The backlink source is authorized by the scope the service issues and the adapter joins under, never per row.
          const backlink = stripComments(read('hono/handlers/backlink.ts'));
          expect(backlink).toContain('listBacklinks(');
          expect(backlink).not.toMatch(/readViewer\(|loadGrantedPage\(|loadReadablePageRow\(|crowi\.model\(|isGrantedFor\(|isDraftStatusHiddenFrom\(/);
          const backlinkService = stripComments(read('service/backlink-list.ts'));
          expect(backlinkService).toContain('authorizeRelatedPageRead(');
          expect(backlinkService).toContain("issuePageListScope(deps.listAuthorizer, { actorId, lifecycle: 'any' })");
          const backlinkAdapter = stripComments(read('repository/mongoose/backlink-repository.ts'));
          expect(backlinkAdapter).toContain('buildPageListReadFilter(scope)');
          expect(backlinkAdapter).not.toMatch(/isGrantedFor\(|isDraftStatusHiddenFrom\(/);

          // The collab token decides through the collab probe, whose read entry applies the draft rule.
          const pageCollab = stripComments(read('hono/handlers/page-collab.ts'));
          expect(pageCollab).toContain('probeCollabAccess(crowi');
          expect(pageCollab).not.toMatch(/\.isCreator\(|isGrantedFor\(/);

          // The user page lists delegate to the list service: no viewer, static or relation read in the routes.
          const userRoutes = stripComments(read('hono/handlers/user.ts'));
          const pagesRoute = sliceBetween(userRoutes, /getUserPagesRoute, async/, /getUserSubpagesRoute, async/);
          const subpagesRoute = sliceBetween(userRoutes, /getUserSubpagesRoute, async/, /$^/);
          for (const [name, route] of [
            ['pages', pagesRoute],
            ['subpages', subpagesRoute],
          ] as const) {
            expect({ name, delegates: route.includes('handleUserPageList(') }).toEqual({ name, delegates: true });
            for (const forbidden of ['readViewer(', 'findListByCreator(', 'findSubpagesByUserNamespace(', 'populatePageRelationData(']) {
              expect({ name, forbidden, present: route.includes(forbidden) }).toEqual({ name, forbidden, present: false });
            }
          }

          // The sites this leaf leaves alone keep delegating to the helper with no direct creator check on a draft.
          for (const [file, helper] of [
            ['hono/handlers/search.ts', 'isDraftHiddenFrom('],
            ['hono/handlers/page-history.ts', 'isDraftStatusHiddenFrom('],
            ['hono/handlers/draft.ts', 'isDraftHiddenFrom('],
          ] as const) {
            const source = stripComments(read(file));
            expect({ file, delegates: source.includes(helper) }).toEqual({ file, delegates: true });
            expect({ file, directCreatorCheck: /\.isCreator\(/.test(source) }).toEqual({ file, directCreatorCheck: false });
          }
        });
      });
    });
  });

  describe('legacy grant helpers', () => {
    describe('L-1 / L-2 のqueryと再export同一性', () => {
      describe('keeps creator profile PUBLIC behavior and path list count semantics while re-exporting both helpers from page', () => {
        it('L-1 / L-2 のqueryと再export同一性', () => {
          const [creator, viewer] = [idOf(10), idOf(11)];
          const readFilter = { $and: [{ marker: 'read-filter' }] };
          // The creator's own listing sees drafts and any grant; a foreign viewer is limited to PUBLIC rows. Both keep
          // the viewer's read filter on top.
          expect(creatorPageListMatch(creator, { id: creator, readFilter, authority: 'legacy' })).toEqual({
            creator,
            redirectTo: null,
            $or: [{ status: null }, { status: 'published' }, { status: 'draft' }],
            $and: [readFilter],
          });
          expect(creatorPageListMatch(creator, { id: viewer, readFilter, authority: 'legacy' })).toEqual({
            creator,
            redirectTo: null,
            $or: [{ status: null }, { status: 'published' }],
            $and: [readFilter],
            grant: 1,
          });

          // The reading path listing: the path condition (with the slash-less twin of a portal path) and the viewer's
          // read filter, nothing else — which statuses are listed is the viewer's lifecycle.
          expect(readStartWithPageListMatch('/foo/', { id: viewer, readFilter })).toEqual({
            $and: [{ $or: [{ path: /^\/foo\// }, { path: '/foo' }] }, readFilter],
          });
          expect(readStartWithPageListMatch('/foo', { id: viewer, readFilter }, { excludeIds: [idOf(5)] })).toEqual({
            $and: [{ $or: [{ path: /^\/foo/ }] }, readFilter],
            _id: { $nin: [idOf(5)] },
          });
          expect(readStartWithPageListMatch('/', { id: viewer, readFilter })).toEqual({ $and: [{ $or: [{ path: /^\// }] }, readFilter] });

          // The mutation-side member enumeration keeps its legacy grant and status rule.
          const withDeleted = startWithPageListMatch('/foo/', viewer, { includeDeletedPage: true });
          expect(withDeleted.redirectTo).toBeNull();
          expect(withDeleted.$or).toEqual(visiblePageGrantOr(viewer));
          expect((withDeleted.$and as unknown[]).length).toBe(1);
          const ordinary = startWithPageListMatch('/foo/', viewer, { excludeIds: [idOf(5)] });
          expect((ordinary.$and as unknown[]).length).toBe(2);
          expect(ordinary._id).toEqual({ $nin: [idOf(5)] });
          expect(visiblePageStatusOr(viewer)).toEqual([{ status: null }, { status: 'published' }, { status: 'draft', creator: viewer }]);

          // `page.ts` re-exports the very same functions, so existing importers are unaffected.
          expect((pageModule as Record<string, unknown>).creatorPageListMatch).toBeUndefined();
          for (const name of [
            'readStartWithPageListMatch',
            'startWithPageListMatch',
            'visiblePageGrantOr',
            'visiblePageStatusOr',
            'isTransitionalPageStatus',
            'isDraftStatusHiddenFrom',
            'isLegacyPageGrantedFor',
          ] as const) {
            expect((pageModule as Record<string, unknown>)[name]).toBe((visibility as Record<string, unknown>)[name]);
          }
          for (const name of [
            'STATUS_WIP',
            'STATUS_PUBLISHED',
            'STATUS_DELETED',
            'STATUS_DEPRECATED',
            'STATUS_DRAFT',
            'STATUS_RENAMING',
            'STATUSES',
            'PAGE_TRANSITIONAL_STATUSES',
          ] as const) {
            expect((pageModule as Record<string, unknown>)[name]).toEqual((visibility as Record<string, unknown>)[name]);
          }
        });
      });

      describe('keeps pure legacy grant decisions equal to query clauses and evaluates redirect stubs without a target fixture', () => {
        it('L-1 / L-2 のqueryと再export同一性', async () => {
          const actor = await makeUser(crowi);
          const other = await makeUser(crowi);
          const fixtures: { label: string; fields: Record<string, unknown> }[] = [
            { label: 'public', fields: { grant: 1 } },
            { label: 'null grant', fields: { grant: null } },
            { label: 'absent grant', fields: {} },
            { label: 'restricted creator not listed', fields: { grant: 2, creator: actor._id, grantedUsers: [] } },
            { label: 'restricted listed', fields: { grant: 2, creator: other._id, grantedUsers: [actor._id] } },
            { label: 'restricted foreign', fields: { grant: 2, creator: other._id, grantedUsers: [other._id] } },
            { label: 'specified listed', fields: { grant: 3, creator: other._id, grantedUsers: [actor._id, other._id] } },
            { label: 'specified foreign', fields: { grant: 3, creator: other._id, grantedUsers: [] } },
            { label: 'owner own', fields: { grant: 4, creator: actor._id, grantedUsers: [actor._id] } },
            { label: 'owner foreign', fields: { grant: 4, creator: other._id, grantedUsers: [other._id] } },
            { label: 'restricted no creator', fields: { grant: 2, grantedUsers: [actor._id] } },
            { label: 'redirect stub public', fields: { grant: 1, redirectTo: '/somewhere' } },
            { label: 'redirect stub restricted foreign', fields: { grant: 2, creator: other._id, redirectTo: '/elsewhere' } },
          ];
          const ids = new Map<string, Types.ObjectId>();
          for (const fixture of fixtures) ids.set(fixture.label, await insertRawPage({ ...fixture.fields, path: `/parity/${hexOf(newId())}` }));

          const queried = new Set(
            (
              await collectionOf('pages')
                .find({ $or: visiblePageGrantOr(actor._id) as never })
                .project({ _id: 1 })
                .toArray()
            ).map((r) => hexOf(r._id as Types.ObjectId)),
          );
          for (const fixture of fixtures) {
            const row = await collectionOf('pages').findOne({ _id: ids.get(fixture.label) });
            // A redirect stub is evaluated as the Page it is, with no target row anywhere in the fixture set.
            expect({ label: fixture.label, pure: isLegacyPageGrantedFor(row as never, actor._id) }).toEqual({
              label: fixture.label,
              pure: queried.has(hexOf(row?._id as Types.ObjectId)),
            });
          }
          await clearCollections('pages');
        });
      });
    });
  });
});

// Case: AC-12 — the creator listing's legacy-only PUBLIC condition follows the viewer's authority.
describe('legacy/compareの他人一覧だけPUBLIC追加、modelはgrant条件なし、本人draftを含み他人draft・trash/stubは除外', () => {
  const creator = new Types.ObjectId();
  const other = new Types.ObjectId();
  const readFilter = { $and: [{ marker: 'read-filter' }] };

  it('adds the PUBLIC condition only for a legacy viewer (legacy and compare alike) listing someone else', () => {
    const legacyOther = visibility.creatorPageListMatch(creator, { id: other, readFilter, authority: 'legacy' });
    expect(legacyOther.grant).toBe(1);
    const legacyOwn = visibility.creatorPageListMatch(creator, { id: creator, readFilter, authority: 'legacy' });
    expect(legacyOwn).not.toHaveProperty('grant');
  });

  it('leaves the model viewer to its read filter alone', () => {
    for (const id of [creator, other]) {
      const match = visibility.creatorPageListMatch(creator, { id, readFilter, authority: 'model' });
      expect(match).not.toHaveProperty('grant');
      expect(match.$and).toEqual([readFilter]);
    }
  });

  it('keeps the creator, real-Page and status conditions in every authority: own drafts only, never the trash or a stub', () => {
    for (const authority of ['legacy', 'model'] as const) {
      const own = visibility.creatorPageListMatch(creator, { id: creator, readFilter, authority });
      expect(own).toMatchObject({ creator, redirectTo: null, $or: [{ status: null }, { status: 'published' }, { status: 'draft' }] });
      const foreign = visibility.creatorPageListMatch(creator, { id: other, readFilter, authority });
      expect(foreign).toMatchObject({ creator, redirectTo: null, $or: [{ status: null }, { status: 'published' }] });
      expect(JSON.stringify(foreign.$or)).not.toContain('deleted');
    }
  });
});

describe('path prefix conditions match the path literally', () => {
  const prefixRegexOf = (match: Record<string, unknown>): RegExp => {
    const and = match.$and as Record<string, unknown>[];
    const or = and[0].$or as { path: unknown }[];
    return or[0].path as RegExp;
  };
  const viewer = { authority: 'model', readFilter: {} } as unknown as Parameters<typeof readStartWithPageListMatch>[1];

  it.each([
    ['startWithPageListMatch', (p: string) => startWithPageListMatch(p, idOf(1))],
    ['readStartWithPageListMatch', (p: string) => readStartWithPageListMatch(p, viewer)],
  ])('%s treats regex metacharacters in the path as plain characters', (_name, build) => {
    const regex = prefixRegexOf(build('/a.c/'));
    expect(regex.test('/a.c/child')).toBe(true);
    expect(regex.test('/abc/child')).toBe(false);
    expect(prefixRegexOf(build('/x|/')).test('/other')).toBe(false);
  });

  it('does not throw on a path that is not a valid regular expression', () => {
    expect(() => readStartWithPageListMatch('/a(', viewer)).not.toThrow();
    expect(prefixRegexOf(readStartWithPageListMatch('/a(', viewer)).test('/a(b')).toBe(true);
  });
});

describe('the path list route and the shared pager arithmetic (source gates)', () => {
  it('keeps every list read behind a list service: the route holds no find, count, portal read or projection', () => {
    const pageRoutes = stripComments(read('hono/handlers/page.ts'));
    const route = sliceBetween(pageRoutes, /\.openapi\(listPagesRoute, async/, /listPageChildrenRoute, async/);
    expect(route).toContain('handlePageList(');
    expect(route).toContain('handleCreatorPageList(');
    expect(route).not.toMatch(
      /Page\.(find|findOne|countDocuments|populate|findPortalPage|findReadableList)|readViewer\(|projectViewerCallerAccess\(|populatePageRelationData\(/,
    );
    expect(pageRoutes).not.toContain('findPortalPage');
    expect(pageRoutes).not.toContain('isOccupiedByReadableStub');
    expect(pageRoutes).not.toContain('computeRevisionRenderArtifactsAsync(');
  });

  it('keeps the profile route behind the profile service: no direct find, count, authorization or enrichment', () => {
    const userRoutes = stripComments(read('hono/handlers/user.ts'));
    const route = sliceBetween(userRoutes, /\.openapi\(getUserPageRoute, async/, /getUserBookmarksRoute, async/);
    expect(route).toContain('handleUserPage(');
    expect(route).not.toMatch(
      /(Page|User|Bookmark|Like|Comment)\.(find|findOne|countDocuments|populate|countByUserId|findListByCreator|findByUserId|findUserByUsername)|readViewer\(|populatePageRelationData\(/,
    );
  });

  it('keeps both bookmark list routes behind the bookmark list service: no model, authorization, enrichment or pager in the routes', () => {
    const userRoutes = stripComments(read('hono/handlers/user.ts'));
    const userRoute = sliceBetween(userRoutes, /\.openapi\(getUserBookmarksRoute, async/, /\.openapi\(getUserPagesRoute, async/);
    expect(userRoute).toContain('handleUserBookmarks(');
    expect(userRoute).toContain('services.listUserBookmarks');
    const bookmarkRoutes = stripComments(read('hono/handlers/bookmark.ts'));
    const mineRoute = sliceBetween(bookmarkRoutes, /\.openapi\(listMyBookmarksRoute, async/, /\.openapi\(addBookmarkRoute, async/);
    expect(mineRoute).toContain('handleMyBookmarks(');
    expect(mineRoute).toContain('listMyBookmarks');
    for (const route of [userRoute, mineRoute]) {
      expect(route).not.toMatch(
        /(Page|User|Bookmark|Like)\.(find|findOne|countDocuments|populate|findByUserId|findByUser|populatePage|findUserByUsername)|readViewer\(|authorizePagesRead\(|populatePageRelationData\(|pagerByTotal\(/,
      );
    }
    // The old list helpers and the temporary profile reader are gone from production code.
    for (const file of [
      'hono/handlers/_helpers/bookmark-response.ts',
      'hono/handlers/user.ts',
      'hono/handlers/bookmark.ts',
      'hono/index.ts',
      'service/user-page.ts',
    ]) {
      expect({
        file,
        stale: /bookmarksToResponseList|bookmarksToListRows|LegacyProfileBookmark|legacy-profile-bookmark/.test(stripComments(read(file))),
      }).toEqual({
        file,
        stale: false,
      });
    }
  });

  it('computes every pager through the helpers: no inline offset arithmetic is left in any list', () => {
    const sites: Array<[string, string, RegExp | null]> = [
      ['service/creator-page-list.ts', 'createCreatorPageListService', /pagerByFullPage\(/],
      ['service/creator-page-list.ts', 'createCreatorPageListService', /pagerFromHasNext\(/],
      ['service/bookmark-list.ts', 'createBookmarkListServices', /pagerByTotal\(/],
      ['service/user-page-list.ts', 'createUserPageListServices', /pagerByTotal\(/],
      ['service/member-list.ts', 'createMemberListService', /pagerByTotal\(/],
      ['service/revision-list.ts', 'createRevisionListService', /pagerFromHasNext\(/],
      ['hono/handlers/notification.ts', 'registerNotificationRoutes', /pagerFromHasNext\(/],
      ['service/page-list.ts', 'createPathListService', /pagerByFullPage\(/],
    ];
    for (const [file, name, helper] of sites) {
      const source = stripComments(read(file));
      expect({ file, name, helper: helper ? helper.test(source) : true }).toEqual({ file, name, helper: true });
      expect({ file, inline: /offset \+ limit|Math\.max\(0, offset - limit\)/.test(source) }).toEqual({ file, inline: false });
    }
  });
});

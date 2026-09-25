import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import { clearCollections, collectionOf, hexOf, insertRawPage, makeUser, newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { isDraftHiddenFrom } from 'src/util/ts-rest-helpers';
import * as pageModule from './page';
import {
  creatorPageListMatch,
  isDraftStatusHiddenFrom,
  isLegacyPageGrantedFor,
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

const walkProduction = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === '__fixtures__') continue;
      walkProduction(full, out);
    } else if (entry.name.endsWith('.ts') && !/\.(test|test-d|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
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

    it('covers published own draft foreign draft and missing creator or viewer through one leaf decision matrix across every production boundary', async () => {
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
      await expect(Page.findPageByIdForSharedLinkAccess(ownDraft, viewer)).rejects.toMatchObject(notFound);
      await expect(Page.findPageByIdForSharedLinkAccess(creatorless, viewer)).rejects.toMatchObject(notFound);
      await expect(Page.findPage('/vis/own', viewer)).rejects.toMatchObject(notFound);
      await expect(Page.findPage('/vis/orphan', viewer)).rejects.toMatchObject(notFound);
      await expect(Page.findPage('/vis/own', owner)).resolves.toBeDefined();
      await clearCollections('pages');
    });

    it('requires the enumerated production sites to call the shared draft helper before legacy grant or creator evaluation', () => {
      const pageSource = stripComments(read('models/page.ts'));
      for (const name of ['findPageByIdAndGrantedUser', 'findPageByIdForReentry', 'findPageByIdForSharedLinkAccess', 'findPage']) {
        const body = sliceBetween(pageSource, new RegExp(`pageSchema\\.statics\\.${name} = async function`), /pageSchema\.statics\.\w+ = /);
        const helper = body.indexOf('isDraftHiddenFromViewer(');
        const legacy = Math.min(...['isGrantedFor(', 'isCreator('].map((needle) => (body.indexOf(needle) < 0 ? Infinity : body.indexOf(needle))));
        expect({ name, helperFirst: helper >= 0 && helper < legacy }).toEqual({ name, helperFirst: true });
      }
      expect(pageSource).toContain('isDraftStatusHiddenFrom(page.status');

      const revisionOwner = sliceBetween(stripComments(read('util/ts-rest-helpers.ts')), /export const resolveGrantedRevisionOwner/, /$^/);
      expect(revisionOwner.indexOf('isDraftHiddenFrom(')).toBeGreaterThan(-1);
      expect(revisionOwner.indexOf('isDraftHiddenFrom(')).toBeLessThan(revisionOwner.indexOf('isGrantedFor('));

      const comment = stripComments(read('hono/handlers/comment.ts'));
      const listBranch = sliceBetween(comment, /Page\.findPageById\(page_id!\)/, /comments = await Comment\.getCommentsByPageId/);
      expect(listBranch.indexOf('isDraftHiddenFrom(')).toBeLessThan(listBranch.indexOf('isGrantedFor('));
      const deleteBranch = sliceBetween(comment, /deleteCommentRoute, async/, /Comment\.findOne\(/);
      expect(deleteBranch.indexOf('isDraftHiddenFrom(')).toBeGreaterThan(-1);
      expect(deleteBranch.indexOf('isDraftHiddenFrom(')).toBeLessThan(deleteBranch.indexOf('isGrantedFor('));

      const backlink = stripComments(read('hono/handlers/backlink.ts'));
      const toResponse = sliceBetween(backlink, /const toBacklinkResponse =/, /export const registerBacklinkRoutes/);
      expect(toResponse.indexOf('isHiddenDraftFromPage(')).toBeLessThan(toResponse.indexOf('isGrantedFor('));
      expect(backlink).toContain('isDraftStatusHiddenFrom(');

      // The other enumerated sites delegate to the helper and keep no direct creator check on a draft.
      for (const [file, helper] of [
        ['hono/handlers/search.ts', 'isDraftHiddenFrom('],
        ['hono/handlers/page-history.ts', 'isDraftStatusHiddenFrom('],
        ['hono/handlers/page-collab.ts', 'isDraftHiddenFrom('],
        ['hono/handlers/draft.ts', 'isDraftHiddenFrom('],
      ] as const) {
        const source = stripComments(read(file));
        expect({ file, delegates: source.includes(helper) }).toEqual({ file, delegates: true });
        expect({ file, directCreatorCheck: /\.isCreator\(/.test(source) }).toEqual({ file, directCreatorCheck: false });
      }
    });

    it('equals the frozen direct isGrantedFor inventory including helper-first sites isUnlinkable bookmark presence and the method definition', () => {
      const counts: Record<string, number> = {};
      for (const file of walkProduction(SRC)) {
        const source = stripComments(fs.readFileSync(file, 'utf8'));
        const calls = (source.match(/\.isGrantedFor\(/g) ?? []).length + (source.match(/methods\.isGrantedFor = /g) ?? []).length;
        if (calls > 0) counts[path.relative(SRC, file)] = calls;
      }
      expect(counts).toEqual({
        // helper-first: comment page-id list/delete, backlink, revision owner
        'hono/handlers/comment.ts': 2,
        'hono/handlers/backlink.ts': 1,
        'util/ts-rest-helpers.ts': 1,
        // page.ts: four helper-first statics, `isUnlinkable`, and the method's own definition
        'models/page.ts': 6,
        // no draft predicate: phase 2 replaces them
        'models/bookmark.ts': 1,
        'presence/attach.ts': 1,
      });
    });

    it('classifies isUnlinkable as the phase two preexisting throw site and presence hasReadPermission as catch-to-deny false', () => {
      const page = stripComments(read('models/page.ts'));
      const unlinkable = sliceBetween(page, /pageSchema\.methods\.isUnlinkable = /, /pageSchema\.methods\.unlink = /);
      expect(unlinkable).toContain('this.isGrantedFor(userData)');
      expect(unlinkable).not.toMatch(/isDraft|isDraftStatusHiddenFrom|isDraftHiddenFromViewer/);

      const bookmark = stripComments(read('models/bookmark.ts'));
      expect(bookmark).toContain('page.isGrantedFor(requestUser)');
      expect(bookmark).not.toMatch(/isDraftStatusHiddenFrom|isDraftHiddenFrom/);

      const presence = stripComments(read('presence/attach.ts'));
      const has = sliceBetween(presence, /hasReadPermission/, /$^/);
      expect(has).toContain('page.isGrantedFor(userDoc)');
      expect(has).toMatch(/catch[\s\S]{0,200}return false/);
    });
  });

  describe('legacy grant helpers', () => {
    it('keeps creator profile PUBLIC behavior and path list count semantics while re-exporting both helpers from page', () => {
      const [creator, viewer] = [idOf(10), idOf(11)];
      // The creator's own listing sees drafts and any grant; a foreign viewer is limited to PUBLIC rows.
      expect(creatorPageListMatch(creator, creator)).toEqual({
        creator,
        redirectTo: null,
        $or: [{ status: null }, { status: 'published' }, { status: 'draft' }],
      });
      expect(creatorPageListMatch(creator, viewer)).toEqual({ creator, redirectTo: null, $or: [{ status: null }, { status: 'published' }], grant: 1 });

      const withDeleted = startWithPageListMatch('/foo/', viewer, { includeDeletedPage: true });
      expect(withDeleted.redirectTo).toBeNull();
      expect(withDeleted.$or).toEqual(visiblePageGrantOr(viewer));
      expect((withDeleted.$and as unknown[]).length).toBe(1);
      const ordinary = startWithPageListMatch('/foo/', viewer, { excludeIds: [idOf(5)] });
      expect((ordinary.$and as unknown[]).length).toBe(2);
      expect(ordinary._id).toEqual({ $nin: [idOf(5)] });
      expect(visiblePageStatusOr(viewer)).toEqual([{ status: null }, { status: 'published' }, { status: 'draft', creator: viewer }]);

      // `page.ts` re-exports the very same functions, so existing importers are unaffected.
      for (const name of [
        'creatorPageListMatch',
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

    it('keeps pure legacy grant decisions equal to query clauses and evaluates redirect stubs without a target fixture', async () => {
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

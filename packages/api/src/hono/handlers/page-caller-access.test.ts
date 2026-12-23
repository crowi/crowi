import type { PageCallerAccess } from '@crowi/api-contract';
import type { SearchDriver, SearchHits } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as readAdapter from 'src/service/page-authorization-read';
import * as callerAccess from 'src/service/page-caller-access';
import { normalizeReadPageEvidence } from 'src/models/page-read-evidence';
import * as loggerModule from 'src/util/logger';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;
type Ops = PageCallerAccess['operations'];

const PREFIX = '/caller-access/';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');

const ops = (...allowed: (keyof Ops)[]): Ops => ({
  readContent: allowed.includes('readContent'),
  addComment: allowed.includes('addComment'),
  editContent: allowed.includes('editContent'),
  revertRevision: allowed.includes('revertRevision'),
  writeAttachments: allowed.includes('writeAttachments'),
  changePolicy: allowed.includes('changePolicy'),
});

const MODEL_ACCESS_KEYS = ['accountLevel', 'authorityMode', 'effectiveLevel', 'operations'];

describe('caller access on page reads (GET /pages, /pages/list, /pages/children, /search)', () => {
  let creator: Seeded;
  let reader: Seeded;
  let commenter: Seeded;
  let editor: Seeded;
  let manager: Seeded;

  beforeAll(async () => {
    const seed = (name: string) =>
      createTestUser({ name: `CA ${name}`, username: `callerAccess${name}`, email: `caller-access-${name.toLowerCase()}@example.com` });
    creator = await seed('Creator');
    reader = await seed('Reader');
    commenter = await seed('Commenter');
    editor = await seed('Editor');
    manager = await seed('Manager');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await collectionOf('pages').deleteMany({ path: { $regex: `^(/trash)?${PREFIX}` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await collectionOf('personalaccesstokens' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  const levels = () => [
    binding('user', reader.user._id, 'read'),
    binding('user', commenter.user._id, 'comment'),
    binding('user', editor.user._id, 'edit'),
    binding('user', manager.user._id, 'manage'),
  ];

  /** A Page the creator made, under its own policy naming only the given bindings. */
  const anchored = async (path: string, bindings: Parameters<typeof publishPolicy>[1] = levels(), options: { status?: string } = {}) => {
    const page = await hierarchy.readyPage(path, creator.user, { status: options.status });
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    return { id: String(page._id), revision: String(page.revision), _id: page._id as Types.ObjectId, head };
  };

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  const pat = async (user: Seeded, scopes: string[]) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: user.user._id, name: `ca-${scopes.join('-')}`, scopes, expiresAt: null });
    return token;
  };
  const oauth = (user: Seeded, scopes: string[]) =>
    createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: { _id: user.user._id, email: user.user.email }, scopes, clientId: 'crowi-cli' });

  const getById = (id: string, token: string) => request(app).get('/api/pages').query({ page_id: id }).set(authHeaders(token));
  const accessOf = async (id: string, token: string): Promise<PageCallerAccess | null> => {
    const res = await getById(id, token);
    expect(res.status).toBe(200);
    return res.body.page.access;
  };

  describe('AC-3: the operations a credential is told match what the routes do', () => {
    it('answers each level and credential, and each operation the access states succeeds on its real route while the others are refused', async () => {
      const page = await anchored(`${PREFIX}matrix`);
      await asModel(async () => {
        const rows: { label: string; token: string; account: string; effective: string; operations: Ops }[] = [
          { label: 'web reader', token: reader.accessToken, account: 'read', effective: 'read', operations: ops('readContent') },
          { label: 'web commenter', token: commenter.accessToken, account: 'comment', effective: 'comment', operations: ops('readContent', 'addComment') },
          {
            label: 'web editor',
            token: editor.accessToken,
            account: 'edit',
            effective: 'edit',
            operations: ops('readContent', 'addComment', 'editContent', 'revertRevision', 'writeAttachments'),
          },
          {
            label: 'web manager',
            token: manager.accessToken,
            account: 'manage',
            effective: 'manage',
            operations: ops('readContent', 'addComment', 'editContent', 'revertRevision', 'writeAttachments', 'changePolicy'),
          },
          { label: 'PAT manager pages:read', token: await pat(manager, ['pages:read']), account: 'manage', effective: 'read', operations: ops('readContent') },
          {
            label: 'OAuth editor pages:read comments:write',
            token: oauth(editor, ['pages:read', 'comments:write']),
            account: 'edit',
            effective: 'comment',
            operations: ops('readContent', 'addComment'),
          },
          {
            label: 'OAuth manager pages:write',
            token: oauth(manager, ['pages:write']),
            account: 'manage',
            effective: 'manage',
            operations: ops('readContent', 'editContent', 'revertRevision'),
          },
          {
            label: 'PAT editor pages:read attachments:write',
            token: await pat(editor, ['pages:read', 'attachments:write']),
            account: 'edit',
            effective: 'read',
            operations: ops('readContent', 'writeAttachments'),
          },
        ];

        for (const row of rows) {
          const access = await accessOf(page.id, row.token);
          expect({ row: row.label, access }).toEqual({
            row: row.label,
            access: { authorityMode: 'model', accountLevel: row.account, effectiveLevel: row.effective, operations: row.operations },
          });

          const current = await getById(page.id, manager.accessToken);
          const currentRevision = current.body.page.revision._id as string;
          const comment = await request(app)
            .post('/api/comments')
            .set(authHeaders(row.token))
            .send({ page_id: page.id, revision_id: currentRevision, comment: `c ${row.label}` });
          const update = await request(app)
            .put('/api/pages')
            .set(authHeaders(row.token))
            .send({ page_id: page.id, body: `edited by ${row.label}` });
          const revert = await request(app)
            .post('/api/pages/revert-to-revision')
            .set(authHeaders(row.token))
            .send({ page_id: page.id, revision_id: page.revision });
          const upload = await request(app)
            .post(`/api/pages/${page.id}/attachments`)
            .set({ Authorization: `Bearer ${row.token}` })
            .attach('file', PNG, { filename: 'pixel.png', contentType: 'image/png' });
          const succeeded = (res: request.Response) => res.status >= 200 && res.status < 300;
          expect({
            row: row.label,
            addComment: succeeded(comment),
            editContent: succeeded(update),
            revertRevision: succeeded(revert),
            writeAttachments: succeeded(upload),
          }).toEqual({
            row: row.label,
            addComment: row.operations.addComment,
            editContent: row.operations.editContent,
            revertRevision: row.operations.revertRevision,
            writeAttachments: row.operations.writeAttachments,
          });
        }
      });
    });

    it('states changePolicy only for a Web manager: a token is told to use the Web and an editor is refused', async () => {
      const page = await anchored(`${PREFIX}policy`);
      await asModel(async () => {
        const managerToken = await pat(manager, ['pages:write']);
        // A stale own revision: the authorization is answered before the revision is compared, so a manager reaches the 409.
        const body = { expectedRevision: '0'.repeat(24), bindings: [{ principalType: 'user', principalId: String(manager.user._id), level: 'manage' }] };
        const put = (token: string) =>
          request(app)
            .put(`/api/pages/${page.id}/access/policy`)
            .set({ ...authHeaders(token), 'idempotency-key': hierarchy.hierarchyKey() })
            .send(body);

        expect((await accessOf(page.id, managerToken))?.operations.changePolicy).toBe(false);
        const viaToken = await put(managerToken);
        expect([viaToken.status, viaToken.body.error?.code]).toEqual([403, 'WEB_APPROVAL_REQUIRED']);

        expect((await accessOf(page.id, editor.accessToken))?.operations.changePolicy).toBe(false);
        const asEditor = await put(editor.accessToken);
        expect(asEditor.status).toBe(403);

        expect((await accessOf(page.id, manager.accessToken))?.operations.changePolicy).toBe(true);
        const asManager = await put(manager.accessToken);
        expect(asManager.status).not.toBe(403);
        expect(asManager.status).not.toBe(400);
      });
    });
  });

  describe('AC-4: every read surface states the same access for the same Page and credential', () => {
    it('get by path and id, at a past revision, every list branch, the portal and content pages, and search agree', async () => {
      const portal = await anchored(PREFIX);
      const page = await anchored(`${PREFIX}doc`);
      const token = oauth(editor, ['pages:read', 'comments:write']);
      await asModel(async () => {
        const expected = await accessOf(page.id, token);
        expect(expected).toMatchObject({ accountLevel: 'edit', effectiveLevel: 'comment' });

        const byPath = await request(app)
          .get('/api/pages')
          .query({ path: `${PREFIX}doc` })
          .set(authHeaders(token));
        expect(byPath.body.page.access).toEqual(expected);
        await request(app).put('/api/pages').set(authHeaders(editor.accessToken)).send({ page_id: page.id, body: 'second' });
        const past = await request(app)
          .get('/api/pages')
          .query({ path: `${PREFIX}doc`, revision_id: page.revision })
          .set(authHeaders(token));
        expect(past.status).toBe(200);
        expect(past.body.page.revision._id).toBe(page.revision);
        expect(past.body.page.access).toEqual(expected);

        const rowOf = (res: request.Response) => (res.body.pages as { _id: string; access: unknown }[]).find((row) => row._id === page.id);
        const byPortal = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(token));
        expect(rowOf(byPortal)?.access).toEqual(expected);
        expect(byPortal.body.portalPage._id).toBe(portal.id);
        expect(byPortal.body.portalPage.access).toEqual(await accessOf(portal.id, token));

        const byContent = await request(app)
          .get('/api/pages/list')
          .query({ path: `${PREFIX}doc/` })
          .set(authHeaders(token));
        expect(byContent.body.portalPage).toBeNull();
        expect(byContent.body.contentPage._id).toBe(page.id);
        expect(byContent.body.contentPage.access).toEqual(expected);

        const byCreator = await request(app)
          .get('/api/pages/list')
          .query({ user: String(creator.user._id) })
          .set(authHeaders(token));
        expect(rowOf(byCreator)?.access).toEqual(expected);
        const byPrefix = await request(app).get('/api/pages/list').query({ path_prefix: PREFIX, limit: 50 }).set(authHeaders(token));
        expect(rowOf(byPrefix)?.access).toEqual(expected);
        const byRoot = await request(app).get('/api/pages/list').query({ limit: 100 }).set(authHeaders(token));
        expect(byRoot.status).toBe(200);
        expect(rowOf(byRoot)?.access).toEqual(expected);

        await withSearchHits({ total: 1, hits: [{ id: page.id, path: `${PREFIX}doc` }] }, async () => {
          const res = await request(app).get('/api/search').query({ q: 'doc' }).set(authHeaders(token));
          expect(res.status).toBe(200);
          expect(res.body.data[0].page.access).toEqual(expected);
        });
      });
    });
  });

  describe('AC-5: child segments state the access of their own page and portal', () => {
    it('separates the leaf from the portal, keeps a directory null, does not lend a descendant level, and exposes no internal id', async () => {
      await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}area/`, [binding('user', reader.user._id, 'comment'), binding('user', manager.user._id, 'manage')]);
      await anchored(`${PREFIX}area`, [binding('user', reader.user._id, 'read'), binding('user', manager.user._id, 'manage')]);
      await anchored(`${PREFIX}dir/strong`, [binding('user', reader.user._id, 'edit'), binding('user', manager.user._id, 'manage')]);
      await asModel(async () => {
        const res = await request(app).get('/api/pages/children').query({ path: PREFIX, depth: 2 }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        const nodes = res.body.children as Record<string, unknown>[];
        const node = (path: string) => nodes.find((n) => String(n.path).replace(/\/$/, '') === `${PREFIX}${path}`) as Record<string, unknown>;
        for (const n of nodes) {
          expect(Object.keys(n)).toEqual(expect.arrayContaining(['pageAccess', 'portalAccess']));
          expect(Object.keys(n).filter((key) => /id$/i.test(key))).toEqual([]);
        }

        expect(node('doc').pageAccess).toMatchObject({ accountLevel: 'read', effectiveLevel: 'read' });
        expect(node('doc').portalAccess).toBeNull();
        expect(node('area').pageAccess).toMatchObject({ accountLevel: 'read' });
        expect(node('area').portalAccess).toMatchObject({ accountLevel: 'comment' });
        expect(node('dir')).toMatchObject({ isPage: false, hasPortal: false, pageAccess: null, portalAccess: null });
        expect(node('dir/strong').pageAccess).toMatchObject({ accountLevel: 'edit' });
        for (const n of nodes) for (const value of [n.pageAccess, n.portalAccess]) if (value) expect(Object.keys(value).sort()).toEqual(MODEL_ACCESS_KEYS);
      });
    });

    it('answers null for an output id the re-read does not return, keeping the other ids', async () => {
      const gone = await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}other`);
      await asModel(async () => {
        // Between the scan and the re-read the page moves to the trash, which the live read filter no longer returns.
        const Page = crowi.model('Page');
        const find = Page.find.bind(Page);
        jest.spyOn(Page, 'find').mockImplementation(((filter: Record<string, unknown>, ...rest: unknown[]) => {
          const query = (find as (...args: unknown[]) => { exec: () => Promise<unknown> })(filter, ...rest);
          if (filter && '$and' in filter && '_id' in filter) {
            const exec = query.exec.bind(query);
            query.exec = async () => {
              await Page.collection.updateOne({ _id: gone._id }, { $set: { status: 'deleted' } });
              return exec();
            };
          }
          return query;
        }) as never);
        const res = await request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        const node = (segment: string) => res.body.children.find((n: { segment: string }) => n.segment === segment);
        expect(node('doc')).toMatchObject({ isPage: true, pageAccess: null });
        expect(node('other').pageAccess).toMatchObject({ accountLevel: 'read' });
      });
    });
  });

  describe('AC-6: an access that cannot be evaluated is null and never changes the read', () => {
    it('is null under legacy authority on every surface', async () => {
      const page = await anchored(`${PREFIX}doc`);
      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
      expect(await accessOf(page.id, creator.accessToken)).toBeNull();
      const list = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(creator.accessToken));
      expect(list.body.pages.map((row: { access: unknown }) => row.access)).toEqual([null]);
      const tree = await request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(creator.accessToken));
      expect(tree.body.children).toEqual([expect.objectContaining({ segment: 'doc', pageAccess: null, portalAccess: null })]);
      await withSearchHits({ total: 1, hits: [{ id: page.id, path: `${PREFIX}doc` }] }, async () => {
        const res = await request(app).get('/api/search').query({ q: 'doc' }).set(authHeaders(creator.accessToken));
        expect(res.body.data.map((hit: { page: { access: unknown } }) => hit.page.access)).toEqual([null]);
      });
    });

    it('keeps the existing 403 and 404 answers, and answers a readable redirect stub with its redirect and a null access', async () => {
      const denied = await anchored(`${PREFIX}denied`, [binding('user', manager.user._id, 'manage')]);
      await anchored(`${PREFIX}target`);
      const stubPolicy = await publishPolicy(crowi, [binding('user', reader.user._id, 'read')]);
      await hierarchy.rawStub(`${PREFIX}moved`, `${PREFIX}target`, { head: stubPolicy, creator: creator.user._id });
      await asModel(async () => {
        expect((await getById(denied.id, reader.accessToken)).status).toBe(403);
        expect(
          (
            await request(app)
              .get('/api/pages')
              .query({ path: `${PREFIX}nothing` })
              .set(authHeaders(reader.accessToken))
          ).status,
        ).toBe(404);
        const stub = await request(app)
          .get('/api/pages')
          .query({ path: `${PREFIX}moved` })
          .set(authHeaders(reader.accessToken));
        expect(stub.status).toBe(200);
        expect(stub.body.page.redirectTo).toBe(`${PREFIX}target`);
        expect(stub.body.page.access).toBeNull();
      });
    });

    it('projects the access from the snapshot that authorized the body, with no second resolution', async () => {
      const page = await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        const resolve = jest.spyOn(evaluator, 'resolveModelAccessContext');
        const res = await getById(page.id, reader.accessToken);
        expect(res.status).toBe(200);
        expect(res.body.page.access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'read' });
        expect(resolve).toHaveBeenCalledTimes(1);
      });
    });

    it('returns the body with a null access when no snapshot is handed over and the fresh one is unstable', async () => {
      const page = await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        const original = evaluator.resolveModelAccessContext;
        jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation((...args) => {
          if (new Error().stack?.includes('readCallerAccessForPages')) return Promise.resolve({ kind: 'unstable' } as never);
          return original(...args);
        });
        const project = readAdapter.readCallerAccessForPages;
        jest
          .spyOn(readAdapter, 'readCallerAccessForPages')
          .mockImplementation((crowi, pages, actorId, credential, report) => project(crowi, pages, actorId, credential, report));
        const res = await getById(page.id, reader.accessToken);
        expect(res.status).toBe(200);
        expect(res.body.page.revision.body).toBe('body');
        expect(res.body.page.access).toBeNull();
      });
    });

    it('starts the access projection and the three relation reads together on a detail read, and returns both', async () => {
      const page = await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        let started = 0;
        let bothStarted!: () => void;
        const together = new Promise<void>((resolve) => {
          bothStarted = resolve;
        });
        const gate = async () => {
          started += 1;
          if (started === 4) bothStarted();
          await together;
        };
        const project = readAdapter.readCallerAccessForPages;
        const Like = crowi.model('Like');
        const Seen = crowi.model('Seen');
        const likeCounts = Like.getCountsByPageIds.bind(Like);
        const seenCounts = Seen.getCountsByPageIds.bind(Seen);
        const likedBy = Like.getLikedPageIdsByUser.bind(Like);
        jest.spyOn(readAdapter, 'readCallerAccessForPages').mockImplementation(async (...args) => {
          await gate();
          return project(...args);
        });
        jest.spyOn(Like, 'getCountsByPageIds').mockImplementation(async (...args) => {
          await gate();
          return likeCounts(...args);
        });
        jest.spyOn(Seen, 'getCountsByPageIds').mockImplementation(async (...args) => {
          await gate();
          return seenCounts(...args);
        });
        jest.spyOn(Like, 'getLikedPageIdsByUser').mockImplementation(async (...args) => {
          await gate();
          return likedBy(...args);
        });
        const Page = crowi.model('Page');
        const evidenceOf = async () => normalizeReadPageEvidence((await Page.findById(page.id)) as unknown as Record<string, unknown>);
        const before = await evidenceOf();
        const res = await getById(page.id, reader.accessToken);
        expect(res.status).toBe(200);
        expect(started).toBe(4);
        expect(before).not.toBeNull();
        expect(await evidenceOf()).toEqual(before);
        expect(res.body.page.access).toEqual(expect.objectContaining({ effectiveLevel: 'read' }));
        expect(res.body.page).toEqual(expect.objectContaining({ likerCount: 0, seenUsersCount: 0, isLiked: false }));
      });
    });

    it('nulls every row of a list and a search when the snapshot moved, keeping the rows and the totals', async () => {
      const page = await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const before = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(before.body.pages.every((row: { access: unknown }) => row.access !== null)).toBe(true);
        jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockResolvedValue('moved');
        const after = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(after.status).toBe(200);
        expect(after.body.total).toBe(before.body.total);
        expect(after.body.pages.map((row: { _id: string }) => row._id)).toEqual(before.body.pages.map((row: { _id: string }) => row._id));
        expect(after.body.pages.map((row: { access: unknown }) => row.access)).toEqual([null, null]);
        await withSearchHits({ total: 5, hits: [{ id: page.id, path: `${PREFIX}doc` }] }, async () => {
          const res = await request(app).get('/api/search').query({ q: 'doc' }).set(authHeaders(reader.accessToken));
          expect(res.status).toBe(200);
          expect(res.body.meta).toEqual({ total: 5, results: 1 });
          expect(res.body.data[0].page.access).toBeNull();
        });
      });
    });

    it('nulls only the row whose projection throws, never a partial or `none` DTO, and keeps the counts', async () => {
      await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const original = callerAccess.projectCallerAccess;
        let calls = 0;
        jest.spyOn(callerAccess, 'projectCallerAccess').mockImplementation((input) => {
          calls += 1;
          if (calls === 1) throw new Error('projection failed');
          return original(input);
        });
        const res = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(2);
        const accesses = res.body.pages.map((row: { access: PageCallerAccess | null }) => row.access);
        expect(accesses.filter((a: unknown) => a === null)).toHaveLength(1);
        const kept = accesses.find((a: unknown) => a !== null) as PageCallerAccess;
        expect(Object.keys(kept).sort()).toEqual(MODEL_ACCESS_KEYS);
        expect(kept.accountLevel).toBe('read');
      });
    });

    it('answers a fixed 500 when the projection function itself rejects, which its contract rules out and no adapter hides', async () => {
      await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        jest.spyOn(readAdapter, 'projectViewerCallerAccess').mockRejectedValue(new Error('secret projection failure'));
        const res = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
        expect(JSON.stringify(res.body)).not.toContain('secret');
      });
    });

    it('is null while the cutover compares or is frozen, which still decide with the earlier visibility', async () => {
      const page = await anchored(`${PREFIX}doc`);
      await helpers.enableArmsForTest('model-authority');
      for (const mode of ['compare', 'frozen'] as const) {
        await cutover.withCutoverSnapshot(crowi, { mode }, async () => {
          expect({ mode, access: await accessOf(page.id, creator.accessToken) }).toEqual({ mode, access: null });
          const list = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(creator.accessToken));
          expect({ mode, accesses: list.body.pages.map((row: { access: unknown }) => row.access) }).toEqual({ mode, accesses: [null] });
        });
      }
    });

    it('nulls only a row the query handle cannot have returned, on a list and a search, with the counts unchanged', async () => {
      const doc = await anchored(`${PREFIX}doc`);
      const other = await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const original = evaluator.describeModelQueryPageAccess;
        jest
          .spyOn(evaluator, 'describeModelQueryPageAccess')
          .mockImplementation((handle, evidence, path, lifecycle) =>
            String(evidence.pageId) === doc.id ? { kind: 'invalid-read' } : original(handle, evidence, path, lifecycle),
          );
        const list = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(list.status).toBe(200);
        expect(list.body.total).toBe(2);
        const byId = Object.fromEntries(list.body.pages.map((row: { _id: string; access: unknown }) => [row._id, row.access]));
        expect(byId[doc.id]).toBeNull();
        expect(byId[other.id]).toMatchObject({ accountLevel: 'read' });

        const hits = [doc, other].map((page) => ({ id: page.id, path: '' }));
        await withSearchHits({ total: 9, hits }, async () => {
          const res = await request(app).get('/api/search').query({ q: 'x' }).set(authHeaders(reader.accessToken));
          expect(res.body.meta).toEqual({ total: 9, results: 2 });
          const hitAccess = Object.fromEntries(res.body.data.map((hit: { pageId: string; page: { access: unknown } }) => [hit.pageId, hit.page.access]));
          expect(hitAccess[doc.id]).toBeNull();
          expect(hitAccess[other.id]).toMatchObject({ accountLevel: 'read' });
        });
      });
    });

    it('records each failure code once per request, though a list projects its rows and its portal separately', async () => {
      await anchored(PREFIX);
      await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        const warn = jest.fn();
        jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        jest.spyOn(callerAccess, 'projectCallerAccess').mockImplementation(() => {
          throw new Error('projection failed');
        });
        const res = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        expect(res.body.portalPage.access).toBeNull();
        expect(res.body.pages.map((row: { access: unknown }) => row.access)).toEqual([null]);
        const codes = warn.mock.calls.map(([, data]) => (data as { code: string }).code);
        expect(codes).toEqual(['row-failed']);
      });
    });

    it('keeps the existing refusal for a redirect stub whose target the caller cannot read', async () => {
      await anchored(`${PREFIX}secret`, [binding('user', manager.user._id, 'manage')]);
      const stubPolicy = await publishPolicy(crowi, [binding('user', reader.user._id, 'read')]);
      await hierarchy.rawStub(`${PREFIX}gone`, `${PREFIX}secret`, { head: stubPolicy, creator: creator.user._id });
      await asModel(async () => {
        const res = await request(app)
          .get('/api/pages')
          .query({ path: `${PREFIX}gone` })
          .set(authHeaders(reader.accessToken));
        expect({ status: res.status, code: res.body.error?.code }).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      });
    });

    it('nulls only the child field whose projection throws, and logs a fixed sentence with a code and the error name only', async () => {
      await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}area/`);
      await anchored(`${PREFIX}area`);
      await asModel(async () => {
        const warn = jest.fn();
        jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const original = callerAccess.projectCallerAccess;
        let calls = 0;
        jest.spyOn(callerAccess, 'projectCallerAccess').mockImplementation((input) => {
          calls += 1;
          if (calls === 1) throw new TypeError('SECRET-DETAIL /caller-access/doc');
          return original(input);
        });
        const res = await request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        const fields = res.body.children.flatMap((n: { isPage: boolean; hasPortal: boolean; pageAccess: unknown; portalAccess: unknown }) => [
          ...(n.isPage ? [n.pageAccess] : []),
          ...(n.hasPortal ? [n.portalAccess] : []),
        ]);
        expect(fields).toHaveLength(3);
        expect(fields.filter((f: unknown) => f === null)).toHaveLength(1);
        expect(warn).toHaveBeenCalledWith('caller access could not be evaluated; answering null', { code: 'row-failed', errorName: 'TypeError' });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET-DETAIL');

        // Only the re-read of the output ids fails; the scan itself still runs.
        const Page = crowi.model('Page');
        const find = Page.find.bind(Page);
        jest.spyOn(Page, 'find').mockImplementation(((filter: Record<string, unknown>, ...rest: unknown[]) => {
          if (filter && '$and' in filter && '_id' in filter) throw new Error('SECRET-QUERY');
          return (find as (...args: unknown[]) => unknown)(filter, ...rest);
        }) as never);
        warn.mockClear();
        const failed = await request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        expect(failed.status).toBe(200);
        expect(failed.body.children).toHaveLength(2);
        expect(warn).toHaveBeenCalledWith('caller access could not be evaluated; answering null', { code: 'reread-failed', errorName: 'Error' });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET-QUERY');
      });
    });

    it('keeps the child list when the access cannot be read or the snapshot moved, and keeps the empty answer of a failed scan', async () => {
      await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}area/`);
      await asModel(async () => {
        const tree = () => request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(reader.accessToken));
        const segments = (res: request.Response) => res.body.children.map((n: { segment: string }) => n.segment).sort();
        const before = await tree();
        expect(segments(before)).toEqual(['area', 'doc']);

        const moved = jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockResolvedValue('moved');
        const afterMove = await tree();
        expect(afterMove.status).toBe(200);
        expect(segments(afterMove)).toEqual(['area', 'doc']);
        for (const n of afterMove.body.children) expect([n.pageAccess, n.portalAccess]).toEqual([null, null]);
        moved.mockRestore();

        jest.spyOn(readAdapter, 'projectViewerCallerAccess').mockRejectedValue(new Error('re-read failed'));
        const afterFailure = await tree();
        expect(afterFailure.status).toBe(200);
        expect(segments(afterFailure)).toEqual(['area', 'doc']);
        for (const n of afterFailure.body.children) expect([n.pageAccess, n.portalAccess]).toEqual([null, null]);

        jest.restoreAllMocks();
        const Page = crowi.model('Page');
        const find = Page.find.bind(Page);
        const failScan = jest.spyOn(Page, 'find').mockImplementation(((filter: Record<string, unknown>, ...rest: unknown[]) => {
          if (filter && filter.path instanceof RegExp && !('_id' in filter)) throw new Error('scan failed');
          return (find as (...args: unknown[]) => unknown)(filter, ...rest);
        }) as never);
        const failedScan = await tree();
        expect([failedScan.status, failedScan.body]).toEqual([200, { children: [] }]);
        failScan.mockRestore();

        jest.spyOn(readAdapter, 'readPageListScope').mockRejectedValue(new Error('scope failed'));
        const failedScope = await tree();
        expect([failedScope.status, failedScope.body]).toEqual([200, { children: [] }]);
        jest.restoreAllMocks();

        jest.spyOn(crowi.model('User'), 'find').mockImplementation((() => {
          throw new Error('updater lookup failed');
        }) as never);
        const failedUpdaters = await tree();
        expect([failedUpdaters.status, failedUpdaters.body]).toEqual([200, { children: [] }]);
      });
    });
  });

  async function withSearchHits(hits: SearchHits, fn: () => Promise<void>): Promise<void> {
    const driver: SearchDriver = {
      supportsAuthorizationFilter: true,
      async index() {},
      async remove() {},
      async query() {
        return hits;
      },
    };
    const registries = crowi.pluginRegistries;
    if (!registries) throw new Error('pluginRegistries not initialized');
    const original = registries.active.search;
    registries.active.search = driver;
    try {
      await fn();
    } finally {
      registries.active.search = original;
    }
  }
  describe('a listing by creator (GET /pages/list?user=)', () => {
    const byCreator = (token: string, query: Record<string, string | boolean> = {}) =>
      request(app)
        .get('/api/pages/list')
        .query({ user: String(creator.user._id), ...query })
        .set(authHeaders(token));
    const idsOf = (res: request.Response) => (res.body.pages as { _id: string }[]).map((row) => row._id).sort();

    it('states the access of every readable row, reports no failure, and tells each credential its own', async () => {
      const doc = await anchored(`${PREFIX}doc`);
      const other = await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const warn = jest.fn();
        jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const res = await byCreator(reader.accessToken);
        expect(res.status).toBe(200);
        const rows = (res.body.pages as { _id: string; access: PageCallerAccess | null }[]).filter((row) => [doc.id, other.id].includes(row._id));
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(row.access).not.toBeNull();
          expect(row.access).toMatchObject({ authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read' });
        }
        expect(warn.mock.calls.map(([, data]) => (data as { code: string }).code)).not.toContain('evidence-malformed');

        // The same row for a manager's read-only token: the account may manage, the credential may only read.
        const narrowed = await byCreator(await pat(manager, ['pages:read']));
        const row = (narrowed.body.pages as { _id: string; access: PageCallerAccess }[]).find((candidate) => candidate._id === doc.id);
        expect(row?.access).toMatchObject({ accountLevel: 'manage', effectiveLevel: 'read', operations: ops('readContent') });
      });
    });

    it('with include_deleted lists the readable published Page and leaves the trashed one out, with the access of the one it returns', async () => {
      const published = await anchored(`${PREFIX}published`);
      const trashed = await anchored(`/trash${PREFIX}trashed`, levels(), { status: 'deleted' });
      await asModel(async () => {
        const revalidate = jest.spyOn(evaluator, 'revalidateModelQueryHandle');
        const res = await byCreator(reader.accessToken, { include_deleted: true });
        expect(res.status).toBe(200);
        const mine = (res.body.pages as { _id: string; access: unknown }[]).filter((row) => [published.id, trashed.id].includes(row._id));
        expect(mine.length).toBeGreaterThanOrEqual(1);
        expect(mine.map((row) => row._id)).toEqual([published.id]);
        expect(mine[0].access).not.toBeNull();
        expect(res.body.total).toBe(res.body.pages.length);
        expect(revalidate).toHaveBeenCalled();
      });
    });

    it('nulls every row when the snapshot moved, keeping the rows and the total', async () => {
      await anchored(`${PREFIX}doc`);
      await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const before = await byCreator(reader.accessToken);
        jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockResolvedValue('moved');
        const after = await byCreator(reader.accessToken);
        expect(after.status).toBe(200);
        expect(after.body.total).toBe(before.body.total);
        expect(idsOf(after)).toEqual(idsOf(before));
        expect(after.body.pages.every((row: { access: unknown }) => row.access === null)).toBe(true);
      });
    });

    it('nulls only the row whose evidence or projection fails, keeping the others and the counts', async () => {
      const doc = await anchored(`${PREFIX}doc`);
      const other = await anchored(`${PREFIX}other`);
      await asModel(async () => {
        const original = evaluator.describeModelQueryPageAccess;
        jest
          .spyOn(evaluator, 'describeModelQueryPageAccess')
          .mockImplementation((handle, evidence, path, lifecycle) =>
            String(evidence.pageId) === doc.id ? { kind: 'invalid-read' } : original(handle, evidence, path, lifecycle),
          );
        const res = await byCreator(reader.accessToken);
        expect(res.status).toBe(200);
        const byId = Object.fromEntries(res.body.pages.map((row: { _id: string; access: unknown }) => [row._id, row.access]));
        expect(byId[doc.id]).toBeNull();
        expect(byId[other.id]).toMatchObject({ accountLevel: 'read' });
        expect(res.body.total).toBe(res.body.pages.length);
      });
    });

    it('is null for every row while the cutover is on the earlier authority, compares or is frozen', async () => {
      await anchored(`${PREFIX}doc`);
      await helpers.enableArmsForTest('model-authority');
      for (const mode of ['legacy', 'compare', 'frozen'] as const) {
        await cutover.withCutoverSnapshot(crowi, { mode }, async () => {
          const res = await byCreator(reader.accessToken);
          expect({ mode, status: res.status }).toEqual({ mode, status: 200 });
          expect(res.body.pages.length).toBeGreaterThan(0);
          expect({ mode, accesses: [...new Set(res.body.pages.map((row: { access: unknown }) => row.access))] }).toEqual({ mode, accesses: [null] });
        });
      }
    });

    it('answers a fixed 500 when the projection itself rejects', async () => {
      await anchored(`${PREFIX}doc`);
      await asModel(async () => {
        jest.spyOn(readAdapter, 'projectViewerCallerAccess').mockRejectedValue(new Error('secret projection failure'));
        const res = await byCreator(reader.accessToken);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
        expect(JSON.stringify(res.body)).not.toContain('secret');
      });
    });
  });
});

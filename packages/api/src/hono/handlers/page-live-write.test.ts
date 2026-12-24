import { Types } from 'mongoose';
import type { AttachedCollab, AttachedLiveWriteResult } from 'src/collab/attach';
import { createCollabAuthorizationAdapter } from 'src/collab/authorization';
import { createCollabPersistenceAdapter } from 'src/collab/persistence';
import type { UserDocument } from 'src/models/user';
import * as liveActor from 'src/service/live-actor';
import { collectionOf } from 'src/test/authorization-fixtures';
import { app, crowi, Fixture } from 'src/test/setup';
import { createJwtUtil } from 'src/util/jwt';
import { projectPageForSearch } from 'src/util/page-search-projection';
import request from 'supertest';
import * as Y from 'yjs';

/**
 * `PUT /pages` over a document being edited (RFC-0003 Supplement G3): how each answer of the live writer reaches the
 * wire, what stays on the ordinary write path, and what a Revision made by a live write does to its writer's next one.
 */

// The `@crowi/collab` entry also loads the engine, whose WebSocket dependency is ESM-only and unloadable under jest.
// Nothing here starts an engine; the realtime tests run one in a child process.
jest.mock('@hocuspocus/server', () => ({ Hocuspocus: class {} }));

const PREFIX = '/page-live-write';
const SEED = 'alpha\n\nbeta\n\ngamma\n\ndelta\n';
const TYPED = 'typed by a person\n';
/** What the writer sends: its own change to the seed. */
const SENT = SEED.replace('alpha', 'ALPHA');
/** What gets saved: its change plus the line someone had typed and not saved. */
const SAVED = SENT.replace('gamma\n', `gamma\n${TYPED}`);

let writer: UserDocument;
let other: UserDocument;
let writerToken: string;
let otherToken: string;
let patToken: string;
let seq = 0;

const createUser = async (username: string): Promise<UserDocument> => {
  const [user] = await Fixture.generate('User', [{ name: username, username, email: `${username}@example.com` }]);
  user.status = crowi.model('User').STATUS_ACTIVE;
  await user.save();
  return user as UserDocument;
};

const mintPat = async (user: UserDocument): Promise<string> => {
  const PersonalAccessToken = crowi.model('PersonalAccessToken');
  const { token, tokenHash } = PersonalAccessToken.generateToken();
  await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'page-live-write', scopes: ['write'] });
  return token;
};

const seedPage = async (body = SEED, token = writerToken) => {
  seq += 1;
  const res = await request(app)
    .post('/api/pages')
    .set('Authorization', `Bearer ${token}`)
    .send({ path: `${PREFIX}/${seq}`, body });
  expect(res.status).toBe(200);
  return { pageId: res.body.page._id as string, revisionId: res.body.page.revision._id as string };
};

const put = (token: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
  request(app).put('/api/pages').set('Authorization', `Bearer ${token}`).set(headers).send(payload);

const pageRow = (pageId: string) => collectionOf('pages').findOne({ _id: new Types.ObjectId(pageId) });
const revisionRow = (id: string) => collectionOf('revisions').findOne({ _id: new Types.ObjectId(id) });

const stubAttachment = (result: AttachedLiveWriteResult) => {
  const attachment = {
    writeLive: jest.fn(async () => result),
    invalidatePages: jest.fn(async () => undefined),
    recheckConnections: jest.fn(async () => undefined),
    notifyLiveRead: jest.fn(),
    shutdown: async () => undefined,
  };
  crowi.collabAttachment = attachment;
  return attachment;
};

/** The real live writer over real persistence, with one in-memory document standing in for the engine's. */
const liveAttachment = async (pageId: string, text: string): Promise<AttachedCollab> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const collab = require('@crowi/collab') as typeof import('@crowi/collab');
  const persistence = createCollabPersistenceAdapter(crowi);
  const authorization = createCollabAuthorizationAdapter(crowi);
  const document = new Y.Doc();
  document.getText(collab.CONTENT_FIELD).insert(0, text);
  const docBaseRevisions = collab.createDocBaseRevisionStore();
  const docEpochRevisions = collab.createDocEpochStore();
  const page = await persistence.readPage(pageId);
  if (!page) throw new Error('no page');
  docBaseRevisions.set(pageId, page.canonicalRevisionId);
  docEpochRevisions.bindDocument(document, page.epoch);
  const saveFlow = collab.createSaveFlow({
    persistence,
    compactor: collab.createCompactor({ persistence }),
    contributorsTracker: collab.createContributorsTracker(),
    pageEventPublisher: collab.noopPageEventPublisher,
    docBaseRevisions,
    docEpochRevisions,
    draftPublisher: async () => ({ status: 'skipped' }),
  });
  const liveWriter = collab.createLiveWriter({
    getDocument: (name) => (name === pageId ? document : undefined),
    persistence,
    authorization,
    saveFlow,
    docBaseRevisions,
    docEpochRevisions,
    invalidatedPages: collab.createInvalidatedPagesStore(),
  });
  return {
    async writeLive(input) {
      const result = await liveWriter.writeLive(input);
      if (result.kind === 'conflict') return result.avoid ? { kind: 'conflict', avoid: result.avoid } : { kind: 'conflict' };
      if (result.kind !== 'saved') return { kind: result.kind };
      return { kind: 'saved', revisionId: result.revisionId, page: await persistence.committedPage(result.committed) };
    },
    invalidatePages: async () => undefined,
    recheckConnections: async () => undefined,
    notifyLiveRead: () => undefined,
    shutdown: async () => undefined,
  };
};

/** A page whose current Revision came from a live write by `writer`, with the document gone again. */
const seedLiveWritten = async () => {
  const { pageId, revisionId } = await seedPage();
  crowi.collabAttachment = await liveAttachment(pageId, SEED.replace('gamma\n', `gamma\n${TYPED}`));
  const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });
  crowi.collabAttachment = null;
  expect(res.status).toBe(200);
  return { pageId, revisionId: res.body.page.revision._id as string, response: res };
};

const callMcp = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const res = await request(app)
    .post('/api/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${patToken}`)
    .set(headers)
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  expect(res.status).toBe(200);
  const rpc = String(res.headers['content-type']).includes('text/event-stream')
    ? JSON.parse((res.text.split('\n').find((line) => line.startsWith('data:')) as string).slice('data:'.length))
    : res.body;
  return rpc.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
};

describe('PUT /pages over a live document', () => {
  beforeAll(async () => {
    writer = await createUser('liveWriter');
    other = await createUser('liveOther');
    const jwt = createJwtUtil(crowi);
    writerToken = jwt.generateTokens(writer).accessToken;
    otherToken = jwt.generateTokens(other).accessToken;
    patToken = await mintPat(writer);
  });

  afterEach(() => {
    crowi.collabAttachment = null;
  });

  describe('the answers of the live writer', () => {
    let pageId: string;
    let revisionId: string;
    beforeAll(async () => {
      ({ pageId, revisionId } = await seedPage());
    });

    it('answers a saved write with the page, without the ordinary write', async () => {
      const attachment = stubAttachment({ kind: 'saved', revisionId: new Types.ObjectId().toHexString(), page: null });
      const updatePage = jest.spyOn(crowi.model('Page'), 'updatePage');
      const before = await pageRow(pageId);

      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });

      expect(res.status).toBe(200);
      // No snapshot came with the answer, so the page was re-read.
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.revision.body).toBe(SEED);
      expect(attachment.writeLive).toHaveBeenCalledWith({
        pageId,
        userId: writer._id.toHexString(),
        body: SENT,
        expectedRevisionId: revisionId,
        editVia: 'web',
        actor: { user: { id: writer._id.toHexString(), username: 'liveWriter', name: 'liveWriter', image: null }, toolName: null, via: 'web' },
      });
      expect(updatePage).not.toHaveBeenCalled();
      expect(attachment.invalidatePages).not.toHaveBeenCalled();
      expect((await pageRow(pageId))?.collabLifecycleVersion).toBe(before?.collabLifecycleVersion);
    });

    it.each([
      ['stale', 409, 'PAGE_REVISION_ERROR'],
      ['save-conflict', 409, 'PAGE_REVISION_ERROR'],
      ['conflict', 409, 'PAGE_LIVE_EDIT_CONFLICT'],
      ['applied-unsaved', 503, 'PAGE_LIVE_WRITE_NOT_SAVED'],
    ] as const)('answers %s with %d %s and nothing about the page or the user', async (kind, status, code) => {
      stubAttachment({ kind });

      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: 'a body that must not be echoed' });

      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: { code, message: expect.any(String) } });
      expect(JSON.stringify(res.body)).not.toContain('must not be echoed');
      expect(JSON.stringify(res.body)).not.toContain(writer._id.toHexString());
    });
  });

  describe('who the editors are told wrote', () => {
    const actorOf = (attachment: ReturnType<typeof stubAttachment>) =>
      (attachment.writeLive.mock.calls[0] as unknown as [{ actor?: { toolName: string | null; via: string } }])[0].actor;

    it.each([
      ['claude-code/2.1.0 (cli)', 'Claude Code'],
      ['codex_cli_rs/0.40.0', 'Codex'],
      ['some-agent/1.0', null],
    ])('names an MCP write sent as %s as %s', async (userAgent, toolName) => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'saved', revisionId: new Types.ObjectId().toHexString(), page: null });
      const result = await callMcp('crowi_update_page', { page_id: pageId, revision_id: revisionId, body: SENT }, { 'User-Agent': userAgent });
      expect(result.isError).toBeFalsy();
      expect(actorOf(attachment)).toEqual(expect.objectContaining({ toolName, via: 'pat' }));
    });

    it('never names a REST write by its User-Agent', async () => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'saved', revisionId: new Types.ObjectId().toHexString(), page: null });
      const res = await put(patToken, { page_id: pageId, revision_id: revisionId, body: SENT }, { 'User-Agent': 'claude-code/2.1.0 (cli)' });
      expect(res.status).toBe(200);
      expect(actorOf(attachment)).toEqual(expect.objectContaining({ toolName: null, via: 'pat' }));
    });

    it('writes as before when the name cannot be found', async () => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'saved', revisionId: new Types.ObjectId().toHexString(), page: null });
      const resolve = jest.spyOn(liveActor, 'resolveLiveActor').mockRejectedValueOnce(new Error('lookup failed'));
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });
      resolve.mockRestore();
      expect(res.status).toBe(200);
      expect(actorOf(attachment)).toBeUndefined();
    });
  });

  describe('a conflict with unsaved typing', () => {
    const NO_LINES_MESSAGE =
      'The change overlaps edits by someone else, so nothing was written. Read the page again and retry. If it fails again, their unsaved edits may be spread over much of the page: wait until they save.';
    const linesMessage = (lines: string, revision: string) =>
      `Someone is editing lines ${lines} of revision ${revision} and has not saved, so nothing was written. ` +
      'Reading the page again does not show their edits. Send the change again without touching those lines or inserting between them, or wait until they save.';

    it('names the lines to avoid and their revision, and nothing typed, sent or about the user', async () => {
      const { pageId, revisionId } = await seedPage();
      const typed = SEED.replace('beta', `beta ${TYPED.trim()}`);
      crowi.collabAttachment = await liveAttachment(pageId, typed);
      const sent = SEED.replace('beta', 'BETA must not be echoed');

      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: sent });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: {
          code: 'PAGE_LIVE_EDIT_CONFLICT',
          message: linesMessage('2-4', revisionId),
          details: { revisionId, avoidLines: [{ start: 2, end: 4 }], truncated: false },
        },
      });
      const wire = JSON.stringify(res.body);
      for (const secret of [TYPED.trim(), 'must not be echoed', writer._id.toHexString(), writer.username, other.username]) {
        expect(wire).not.toContain(secret);
      }
      expect(String((await pageRow(pageId))?.revision)).toBe(revisionId);
    });

    it('spells out the first five runs and says there are more', async () => {
      const revision = new Types.ObjectId().toHexString();
      const avoidLines = [1, 5, 9, 13, 17, 21].map((n) => ({ start: n, end: n + 1 }));
      stubAttachment({ kind: 'conflict', avoid: { revisionId: revision, lines: avoidLines, truncated: false } });
      const { pageId, revisionId } = await seedPage();

      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });

      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(linesMessage('1-2, 5-6, 9-10, 13-14, 17-18 and more', revision));
      expect(res.body.error.details).toEqual({ revisionId: revision, avoidLines, truncated: false });
    });

    it('names no lines for a conflict found without them', async () => {
      const { pageId } = await seedLiveWritten();
      const res = await put(writerToken, { page_id: pageId, body: 'x\n'.repeat(260_000) });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: { code: 'PAGE_LIVE_EDIT_CONFLICT', message: NO_LINES_MESSAGE } });
    });

    it('answers someone who may not edit the page as before, with no lines', async () => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'conflict', avoid: { revisionId, lines: [{ start: 1, end: 2 }], truncated: false } });
      await collectionOf('pages').updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { grant: 4, grantedUsers: [writer._id] } });

      const res = await put(otherToken, { page_id: pageId, revision_id: revisionId, body: SENT });

      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Someone is editing');
      expect(attachment.writeLive).not.toHaveBeenCalled();
    });
  });

  describe('what stays on the ordinary write path', () => {
    it('writes the ordinary way, invalidating the live documents, when the page is not written live', async () => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'not-live' });
      const before = await pageRow(pageId);

      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });

      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SENT);
      expect(attachment.invalidatePages).toHaveBeenCalled();
      expect((await pageRow(pageId))?.collabLifecycleVersion).toBeGreaterThan(before?.collabLifecycleVersion ?? 0);
    });

    it('writes without any attachment', async () => {
      const { pageId, revisionId } = await seedPage();
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SENT);
    });

    it('never asks the live writer about a refused write or an artifact page', async () => {
      const { pageId, revisionId } = await seedPage();
      const attachment = stubAttachment({ kind: 'conflict' });
      const body = { page_id: pageId, revision_id: revisionId, body: SENT };

      expect((await put(writerToken, { ...body, revision_id: new Types.ObjectId().toHexString() })).status).toBe(409);
      expect((await put(writerToken, body, { 'X-Crowi-Page-Content-Type': 'nonsense' })).status).toBe(400);
      expect((await put(writerToken, body, { 'X-Crowi-Page-Content-Type': 'artifact' })).status).toBe(400);
      await collectionOf('pages').updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { grant: 4, grantedUsers: [writer._id] } });
      expect((await put(otherToken, body)).status).toBe(404);

      await collectionOf('pages').updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { contentType: 'artifact' } });
      await collectionOf('revisions').updateOne({ _id: new Types.ObjectId(revisionId) }, { $set: { contentType: 'artifact' } });
      await put(writerToken, { ...body, body: '<p>html</p>' });

      expect(attachment.writeLive).not.toHaveBeenCalled();
    });
  });

  describe('a Revision made by a live write', () => {
    it('answers the saved body, holding what the person typed, over REST and MCP', async () => {
      const { pageId, revisionId, response } = await seedLiveWritten();
      expect(response.body.page.revision.body).toBe(SAVED);
      const row = await revisionRow(revisionId);
      expect(row).toMatchObject({ body: SAVED, liveWriteBase: SENT, editVia: 'web' });
      expect(String((await pageRow(pageId))?.revision)).toBe(revisionId);

      const second = await seedPage();
      crowi.collabAttachment = await liveAttachment(second.pageId, SEED.replace('gamma\n', `gamma\n${TYPED}`));
      const result = await callMcp('crowi_update_page', { page_id: second.pageId, revision_id: second.revisionId, body: SENT });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.body).toBe(SAVED);
    });

    it('never shows what the writer sent in a read or in the search document', async () => {
      const { pageId, revisionId } = await seedLiveWritten();
      const get = (url: string) => request(app).get(url).set('Authorization', `Bearer ${writerToken}`);
      const reads = [
        await get(`/api/pages?page_id=${pageId}`),
        await get(`/api/pages/${pageId}/revisions`),
        await get(`/api/pages/revisions/${revisionId}`),
        await get(`/api/pages/revisions?ids=${revisionId}`),
      ];
      for (const res of reads) {
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain('liveWriteBase');
      }
      for (const result of [await callMcp('crowi_get_page', { page_id: pageId }), await callMcp('crowi_get_revision', { id: revisionId })]) {
        expect(result.isError).toBeFalsy();
        expect(JSON.stringify(result)).not.toContain('liveWriteBase');
      }
      const projection = await projectPageForSearch(crowi, pageId);
      expect(projection.kind).toBe('index');
      expect(JSON.stringify(projection)).not.toContain('liveWriteBase');
    });

    it("keeps the person's input when the same writer continues from what it sent", async () => {
      const { pageId, revisionId } = await seedLiveWritten();
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT.replace('delta', 'DELTA') });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SAVED.replace('delta', 'DELTA'));
    });

    it.each([
      ['the document still gone', false],
      ['the page being edited again', true],
    ])('keeps it through a second continuation, with %s', async (_label, liveAgain) => {
      const { pageId, revisionId } = await seedLiveWritten();
      const first = SENT.replace('delta', 'DELTA');
      const afterFirst = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: first });
      expect(afterFirst.status).toBe(200);
      const merged = SAVED.replace('delta', 'DELTA');
      if (liveAgain) crowi.collabAttachment = await liveAttachment(pageId, merged);

      const res = await put(writerToken, { page_id: pageId, revision_id: afterFirst.body.page.revision._id, body: first.replace('beta', 'BETA') });

      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(merged.replace('beta', 'BETA'));
    });

    describe('on a long page, typed into at both ends', () => {
      const long = `first\n${Array.from({ length: 2_000 }, (_, i) => `line ${i} of a long page, some text\n`).join('')}last\n`;
      const typed = (body: string) => body.replace('first\n', 'first\ntyped at the top\n').replace('last\n', 'last\ntyped at the end\n');
      const sent = long.replace('line 1000 ', 'LINE 1000 ');

      const seedLong = async () => {
        const { pageId, revisionId } = await seedPage(long);
        crowi.collabAttachment = await liveAttachment(pageId, typed(long));
        const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: sent });
        crowi.collabAttachment = null;
        expect(res.status).toBe(200);
        expect(res.body.page.revision.body).toBe(typed(sent));
        return { pageId, revisionId: res.body.page.revision._id as string };
      };

      it('takes the next change once the document is gone, keeping both', async () => {
        const { pageId, revisionId } = await seedLong();
        const next = sent.replace('line 500 ', 'LINE 500 ');
        const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: next });
        expect(res.status).toBe(200);
        expect(res.body.page.revision.body).toBe(typed(next));
      });

      it('takes a large addition to the saved body, and refuses one that lost what was typed', async () => {
        const { pageId, revisionId } = await seedLong();
        const addition = Array.from({ length: 1_999 }, (_, i) => `added ${i}\n`).join('');
        const lost = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: sent.replace('last\n', `LAST\n${addition}`) });
        expect(lost.status).toBe(409);
        const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: typed(sent) + addition });
        expect(res.status).toBe(200);
        expect(res.body.page.revision.body).toBe(typed(sent) + addition);
      });
    });

    it('keeps it when the writer names no revision', async () => {
      const { pageId } = await seedLiveWritten();
      const res = await put(writerToken, { page_id: pageId, body: SENT.replace('delta', 'DELTA') });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SAVED.replace('delta', 'DELTA'));
    });

    it('stores a body built on the saved one that rewords the typed line', async () => {
      const { pageId, revisionId } = await seedLiveWritten();
      const reworded = SAVED.replace('typed by a person', 'typed by a person, reworded');
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: reworded });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(reworded);
    });

    it.each([
      ['changes the line next to the typed one without having it', SENT.replace('gamma', 'GAMMA')],
      ['is a rewrite too large to merge', 'x\n'.repeat(260_000)],
    ])('refuses a continuation that %s, and writes nothing', async (_label, body) => {
      const { pageId, revisionId } = await seedLiveWritten();
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAGE_LIVE_EDIT_CONFLICT');
      expect(String((await pageRow(pageId))?.revision)).toBe(revisionId);
    });

    it.each([
      ['another user', () => otherToken],
      ['the same user through another channel', () => patToken],
    ])('stores the body of %s as sent', async (_label, token) => {
      const { pageId, revisionId } = await seedLiveWritten();
      const res = await put(token(), { page_id: pageId, revision_id: revisionId, body: SENT });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SENT);
    });

    it('stores the body as sent over a Revision no live write made', async () => {
      const { pageId, revisionId } = await seedPage(SAVED);
      const res = await put(writerToken, { page_id: pageId, revision_id: revisionId, body: SENT });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(SENT);
    });
  });
});

/**
 * `crowi_batch_move`, `crowi_batch_move_status` and `crowi_batch_move_reverse` through the live `/api/mcp` route.
 */
import type { Types } from 'mongoose';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as adminOperations from 'src/service/page-access/admin-operations';
import { clearCollections, collectionOf, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import request from 'supertest';
import * as dispatchModule from './dispatch';

interface ToolAnswer {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent: Record<string, any>;
}

describe('MCP batch move tools', () => {
  let owner: { _id: Types.ObjectId };
  let token: string;
  let root: PolicySnapshotHead;
  let tag: string;
  let rpcId = 1;
  const originalMakeDispatch = dispatchModule.makeDispatch;

  beforeAll(async () => {
    const name = `mcpbatch${randomTag()}`;
    const created = await createTestUser({ name, username: name, email: `${name}@example.com` });
    owner = { _id: created.user._id as Types.ObjectId };
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const generated = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash: generated.tokenHash, userId: owner._id, name: 'mcp-batch', scopes: ['write'] });
    token = generated.token;
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
    await ensureBatchMoveIndexes(crowi);
  });

  beforeEach(async () => {
    tag = `/mcpb-${randomTag()}`;
    await armOn('model');
    const original = adminOperations.createAdminAuthorizationDispatcher;
    jest
      .spyOn(adminOperations, 'createAdminAuthorizationDispatcher')
      .mockImplementation((target, ports) => original(target, { invalidationPublisher: async () => undefined, ...ports }));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
    await resetNonRootPolicies();
  });

  const at = (path: string) => `${tag}${path}`;
  const page = (path: string) => readyPage(at(path), owner, { head: root });
  const moves = () => [{ from_path: at('/a'), to_path: at('/b'), include_descendants: true }];
  const pathOf = async (id: Types.ObjectId) => (await collectionOf('pages').findOne({ _id: id }))?.path as string;

  const call = async (name: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
    const res = await request(app)
      .post('/api/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } });
    const text = String(res.headers['content-type']).includes('text/event-stream')
      ? JSON.parse(
          res.text
            .split('\n')
            .find((line) => line.startsWith('data:'))
            ?.slice('data:'.length) as string,
        )
      : res.body;
    return text.result;
  };

  /** Record every dispatched request, and let `around` replace what one answers. */
  const interceptDispatch = (around?: (send: () => Promise<unknown>, path: string) => Promise<unknown>) => {
    const sent: Array<{ method: string; path: string; init?: dispatchModule.DispatchInit }> = [];
    const spy = jest.spyOn(dispatchModule, 'makeDispatch').mockImplementation((honoApp, auth, requestId) => {
      const dispatch = originalMakeDispatch(honoApp, auth, requestId);
      return (method, path, init) => {
        sent.push({ method, path, init });
        const send = () => dispatch(method, path, init);
        return around ? around(send, path) : send();
      };
    });
    return { sent, restore: () => spy.mockRestore() };
  };

  /** The answer's text with the untrusted fences (and what they hold) removed. */
  const outsideFences = (answer: ToolAnswer) => answer.content[0].text.replace(/<untrusted-data id="[0-9a-f]+">[\s\S]*?<\/untrusted-data id="[0-9a-f]+">/g, '');

  const expectPathsOnlyInFence = (answer: ToolAnswer) => {
    expect(answer.content[0].text).toContain(tag);
    expect(outsideFences(answer)).not.toContain(tag);
    expect(answer.structuredContent.trust).toBe('untrusted');
  };

  const preview = async () => call('crowi_batch_move', { moves: moves(), preview: true });

  it('previews and executes with what was asked, keeps paths fenced, and returns the key to save first (AC-13, AC-15)', async () => {
    const one = await page('/a/x');
    const recorded = interceptDispatch();

    const shown = await preview();
    expect(shown.isError).toBeFalsy();
    const { previewToken } = shown.structuredContent.preview;
    const key = shown.structuredContent.idempotencyKey as string;
    expect(key).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(recorded.sent).toHaveLength(1);
    expect(recorded.sent[0]).toMatchObject({ method: 'POST', path: '/pages/batch-moves/preview' });
    expect(recorded.sent[0].init?.json).toEqual({ moves: moves() });
    expect(outsideFences(shown)).toContain(key);
    expectPathsOnlyInFence(shown);
    expect(await pathOf(one._id)).toBe(at('/a/x'));

    const done = await call('crowi_batch_move', { moves: moves(), previewToken, idempotencyKey: key });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ outcome: 'succeeded', idempotencyKey: key });
    expect(recorded.sent[1]).toMatchObject({ method: 'POST', path: '/pages/batch-moves' });
    expect(recorded.sent[1].init?.json).toEqual({ moves: moves(), previewToken });
    expect(recorded.sent[1].init?.headers).toEqual({ 'Idempotency-Key': key });
    expectPathsOnlyInFence(done);
    expect(await pathOf(one._id)).toBe(at('/b/x'));
  });

  it('does not call a pending answer a success, and says how to resume it (AC-13)', async () => {
    const operationId = newId().toHexString();
    interceptDispatch(async () => ({ outcome: 'pending', operationId, retryAt: null }));

    const answer = await call('crowi_batch_move', { moves: moves(), previewToken: 'v1.token' });

    const key = answer.structuredContent.idempotencyKey as string;
    expect(answer.structuredContent).toMatchObject({ outcome: 'pending', operationId });
    expect(key).toMatch(/^mcp-/);
    expect(answer.content[0].text).toContain('NOT finished');
    expect(answer.content[0].text).not.toContain('Moved');
    for (const part of [operationId, key]) expect(answer.content[0].text).toContain(part);
  });

  it.each([
    ['a 5xx after the batch was accepted', () => new dispatchModule.ApiToolError(500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } })],
    ['a dispatch that throws', () => new Error('secret detail /private/path')],
  ])('keeps the key it sent after %s, so the same call resumes the same operation (AC-13)', async (_name, failure) => {
    const one = await page('/a/x');
    const { previewToken } = (await preview()).structuredContent.preview;
    const failing = interceptDispatch(async (send) => {
      await send();
      throw failure();
    });

    const lost = await call('crowi_batch_move', { moves: moves(), previewToken });

    const key = lost.structuredContent.idempotencyKey as string;
    expect(lost.isError).toBe(true);
    expect(failing.sent[0].init?.headers).toEqual({ 'Idempotency-Key': key });
    expect(lost.structuredContent.error.code).toBe('INTERNAL_ERROR');
    expect(lost.content[0].text).toContain(key);
    expect(lost.content[0].text).toContain('call crowi_batch_move again');
    expect(JSON.stringify(lost)).not.toContain('secret detail');
    failing.restore();

    const again = await call('crowi_batch_move', { moves: moves(), previewToken, idempotencyKey: key });
    expect(again.structuredContent).toMatchObject({ outcome: 'succeeded' });
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(1);
    expect(await pathOf(one._id)).toBe(at('/b/x'));
  });

  it('says to preview again, not to resend, when the pages changed after the preview', async () => {
    await page('/a/x');
    const shown = (await preview()).structuredContent;
    await page('/a/y');

    const stale = await call('crowi_batch_move', { moves: moves(), previewToken: shown.preview.previewToken, idempotencyKey: shown.idempotencyKey });

    expect(stale.isError).toBe(true);
    expect(stale.structuredContent.error.code).toBe('PREVIEW_STALE');
    expect(stale.content[0].text).toContain('preview: true');
    expect(stale.content[0].text).not.toContain('To continue this same operation');
  });

  it.each([
    [403, 'PAGE_NOT_GRANTED', false],
    [404, 'PAGE_NOT_FOUND', false],
    [409, 'POLICY_UNUSABLE', false],
    // Refused before the batch was looked up, so it says nothing about an operation the key may name.
    [403, 'INSUFFICIENT_SCOPE', true],
    [409, 'AUTHORIZATION_OPERATION_IN_PROGRESS', true],
  ])('after a %i %s, offers the same call again: %p', async (status, code, resend) => {
    interceptDispatch(async () => {
      throw new dispatchModule.ApiToolError(status, { error: { code, message: 'x' } });
    });
    const answer = await call('crowi_batch_move', { moves: moves(), previewToken: 'v1.token' });
    expect(answer.content[0].text.includes('To continue this same operation')).toBe(resend);
  });

  it('keeps the way back to an unfinished batch when its key is sent with other arguments', async () => {
    interceptDispatch(async () => {
      throw new dispatchModule.ApiToolError(409, { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'x' } });
    });
    const { text } = (await call('crowi_batch_move', { moves: moves(), previewToken: 'v1.token', idempotencyKey: 'k'.repeat(16) })).content[0];
    expect(text).toContain('the moves and previewToken it was first sent with');
    expect(text).toContain('For another batch, preview with no idempotencyKey');
    expect(text).not.toContain('To continue this same operation');
  });

  it('refuses arguments it does not know, without dispatching (AC-13)', async () => {
    const recorded = interceptDispatch();
    const answers = [
      await call('crowi_batch_move', { moves: moves(), bogus: true }),
      await call('crowi_batch_move', { moves: [{ ...moves()[0], bogus: true }], preview: true }),
      await call('crowi_batch_move_status', { operationId: newId().toHexString(), bogus: true }),
      await call('crowi_batch_move_reverse', { operationId: '..' }),
    ];
    expect(answers.map((answer) => answer.isError)).toEqual([true, true, true, true]);
    expect(recorded.sent).toEqual([]);
  });

  it('reports the status of a batch and how to go on from it (AC-14)', async () => {
    const operationId = newId().toHexString();
    const counts = { entries: 1, pages: 2, sealed: 2, moved: 1, released: 0, redirects: 0 };
    const stubbed = (state: string, resumable: boolean, undoable: boolean) => ({
      operationId,
      state,
      counts,
      blocked: state === 'pending' ? { code: 'busy' } : null,
      resumable,
      undoable,
    });
    let answer: unknown;
    interceptDispatch(async () => answer);
    const statusOf = async (body: unknown) => {
      answer = body;
      return (await call('crowi_batch_move_status', { operationId })).content[0].text;
    };

    expect(await statusOf(stubbed('pending', true, false))).toContain('call crowi_batch_move again with the same arguments and the same idempotencyKey');
    expect(await statusOf(stubbed('pending', false, false))).toContain('administrator');
    expect(await statusOf(stubbed('succeeded', false, true))).toContain('crowi_batch_move_reverse');
    expect(await statusOf(stubbed('failed', false, false))).not.toContain('crowi_batch_move_reverse');
  });

  it('hands the reverse table straight back to the batch move (AC-14, AC-15)', async () => {
    const one = await page('/a/x');
    const shown = (await preview()).structuredContent.preview;
    const done = await call('crowi_batch_move', { moves: moves(), previewToken: shown.previewToken });
    const { operationId } = done.structuredContent;

    const status = await call('crowi_batch_move_status', { operationId });
    expect(status.structuredContent).toMatchObject({ state: 'succeeded' });

    const reverse = await call('crowi_batch_move_reverse', { operationId });
    expect(reverse.isError).toBeFalsy();
    expectPathsOnlyInFence(reverse);

    const back = await call('crowi_batch_move', { moves: reverse.structuredContent.moves, preview: true });
    expect(back.structuredContent.preview.canExecute).toBe(true);
    const returned = await call('crowi_batch_move', {
      moves: reverse.structuredContent.moves,
      previewToken: back.structuredContent.preview.previewToken,
      idempotencyKey: back.structuredContent.idempotencyKey,
    });
    expect(returned.structuredContent.outcome).toBe('succeeded');
    expect(await pathOf(one._id)).toBe(at('/a/x'));

    const missing = await call('crowi_batch_move_reverse', { operationId: newId().toHexString() });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent.error.code).toBe('PAGE_NOT_FOUND');
  });

  it('says rows remain, and that a count over 500 is a lower bound (AC-26)', async () => {
    const operationId = newId().toHexString();
    interceptDispatch(async () => ({
      operationId,
      notice: 'notice',
      state: 'succeeded',
      moves: [{ page_id: newId().toHexString(), to_path: at('/a'), include_descendants: true, create_redirect: false }],
      remaining: 3,
      entries: [
        {
          index: 0,
          fromPath: at('/a'),
          toPath: at('/b'),
          form: 'folder',
          reason: null,
          message: null,
          moveIndexes: [0],
          remaining: 3,
          pageCount: 502,
          comesAlong: [],
          renamedInside: [],
          notReturned: [],
        },
      ],
    }));

    const answer = await call('crowi_batch_move_reverse', { operationId });

    expect(outsideFences(answer)).toContain('3 more row(s) remain');
    expect(outsideFences(answer)).toContain('call crowi_batch_move_reverse again with the same operationId');
    expect(outsideFences(answer)).toContain('at least 502 pages');
    expectPathsOnlyInFence(answer);
  });
});

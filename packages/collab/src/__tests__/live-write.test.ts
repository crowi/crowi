import { Types } from 'mongoose';
import * as Y from 'yjs';
import * as liveChangeRuns from '../live-change-runs';
import { applyLiveMerge, createLiveWriter, type LiveDocument, type LiveWriteInput } from '../live-write';
import { prepareTheirs } from '../live-merge';
import type { CollabSaveErrorCode } from '../models';
import { CHECKPOINT_ORIGIN } from '../save-flow';
import { CONTENT_FIELD } from '../yjs-doc';
import { createSaveHarness, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/** A full-body write from outside the editor reaches the live document as a minimal change and is saved once. */

const BODY = 'alpha\n\nbravo\n\ncharlie\n';
const TYPED = 'human typed this note\n';
const BODY_TYPED = `alpha\n\nbravo\n${TYPED}\ncharlie\n`;

let memMongo: SmokeMongo;
let models: TestModels;

beforeAll(async () => {
  memMongo = await startInMemoryMongo();
  models = registerTestModels().models;
});
afterAll(async () => {
  await memMongo.stop();
});

const revisionRow = (id: string) => models.Revision.collection.findOne({ _id: new Types.ObjectId(id) });

/** A published page with one revision, its live document (as the engine loads it) and a live writer over it. */
async function setup(body = BODY) {
  const fixtures = makeFixtures(models);
  const { pageId } = await fixtures.seedPage();
  const revisionId = await fixtures.seedRevision(pageId, body);
  const human = (await fixtures.seedUser())._id.toHexString();
  const ai = (await fixtures.seedUser())._id.toHexString();
  const h = createSaveHarness(models);
  const document = (await h.open(pageId, human)).document as LiveDocument & Y.Doc;
  const documents = new Map<string, LiveDocument>([[pageId, document]]);
  const writer = createLiveWriter({
    getDocument: (id) => documents.get(id),
    persistence: h.persistence.port,
    authorization: h.authorization.port,
    saveFlow: h.flow,
    docEpochRevisions: h.docEpochs,
  });
  const text = () => document.getText(CONTENT_FIELD).toString();
  /** Unsaved typing by the human: replace the first `find` with `replacement`, recorded as a contribution. */
  const type = (find: string, replacement: string) => {
    const at = text().indexOf(find);
    document.transact(() => {
      document.getText(CONTENT_FIELD).delete(at, find.length);
      document.getText(CONTENT_FIELD).insert(at, replacement);
    });
    h.tracker.record(pageId, 0, human);
  };
  const write = (newBody: string, overrides: Partial<LiveWriteInput> = {}) =>
    writer.writeLive({ pageId, userId: ai, body: newBody, expectedRevisionId: null, editVia: 'oauth', ...overrides });
  const beginSave = jest.spyOn(h.persistence.port, 'beginSave');
  return { pageId, revisionId, human, ai, h, document, documents, text, type, write, beginSave };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function saved(s: Setup, result: Awaited<ReturnType<Setup['write']>>) {
  if (result.kind !== 'saved') throw new Error(`expected saved, got ${JSON.stringify(result)}`);
  const row = await revisionRow(result.revisionId);
  if (!row) throw new Error('revision missing');
  expect(row.body).toBe(s.text());
  return { revisionId: result.revisionId, row };
}

/** Hold the first call of an async method until `release()`. */
function hold<T extends object, K extends keyof T>(target: T, key: K) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const original = target[key] as unknown as (...args: unknown[]) => Promise<unknown>;
  let held = false;
  target[key] = (async (...args: unknown[]) => {
    if (!held) {
      held = true;
      entered();
      await gate;
    }
    return original(...args);
  }) as unknown as T[K];
  return { release, started };
}

describe('AC-5: a non-overlapping write reaches the live document and is saved once', () => {
  test('the revision holds both the unsaved typing and the change', async () => {
    const s = await setup();
    s.type('bravo\n', `bravo\n${TYPED}`);
    let updates = 0;
    s.document.on('update', () => {
      updates += 1;
    });

    const result = await s.write(BODY.replace('alpha', 'ALPHA').replace('charlie', 'CHARLIE'), { expectedRevisionId: s.revisionId });

    expect(s.text()).toBe(`ALPHA\n\nbravo\n${TYPED}\nCHARLIE\n`);
    expect(updates).toBe(1);
    const { revisionId, row } = await saved(s, result);
    expect(String(row.savedBy)).toBe(s.ai);
    expect(row.contributors.map(String)).toEqual([s.human]);
    expect(row.editVia).toBe('oauth');
    expect(s.h.events.map((event) => event.revisionId)).toEqual([revisionId]);
  });

  test('a draft page stays a draft', async () => {
    const s = await setup();
    await models.Page.collection.updateOne({ _id: new Types.ObjectId(s.pageId) }, { $set: { status: 'draft' } });
    const saveSnapshot = jest.spyOn(s.h.flow, 'saveSnapshot');
    await saved(s, await s.write(BODY.replace('alpha', 'ALPHA')));
    expect(saveSnapshot).toHaveBeenCalledWith(expect.objectContaining({ publishDraft: false }));
  });
});

describe('AC-6: overlap leaves the document alone', () => {
  const untouched = async (s: Setup, run: () => Promise<unknown>) => {
    const before = { text: s.text(), vector: Y.encodeStateVector(s.document) };
    const result = await run();
    expect(s.text()).toBe(before.text);
    expect(Y.encodeStateVector(s.document)).toEqual(before.vector);
    expect(s.beginSave).not.toHaveBeenCalled();
    return result;
  };

  test('a change on the line being typed is a conflict naming the lines of the revision to avoid', async () => {
    const s = await setup();
    s.type('bravo', 'bravo typing');
    expect(await untouched(s, () => s.write(BODY.replace('bravo', 'BRAVO')))).toEqual({
      kind: 'conflict',
      avoid: { revisionId: s.revisionId, lines: [{ start: 2, end: 4 }], truncated: false },
    });
  });

  const rewrite = Array.from({ length: 2500 }, (_, i) => `new line ${i}`).join('\n');

  test('a change too complex to merge is a conflict naming no lines while there is unsaved typing', async () => {
    const s = await setup();
    s.type('bravo', 'bravo typing');
    expect(await untouched(s, () => s.write(rewrite))).toEqual({ kind: 'conflict' });
  });

  test('a change too complex to merge goes the ordinary way when there is nothing unsaved', async () => {
    const s = await setup();
    expect(await untouched(s, () => s.write(rewrite))).toEqual({ kind: 'not-live', reason: 'too-complex' });
  });
});

describe('AC-7: conditions of the live path', () => {
  const page = (s: Setup, $set: Record<string, unknown>) => models.Page.collection.updateOne({ _id: new Types.ObjectId(s.pageId) }, { $set });

  test.each<[string, string, (s: Setup) => unknown]>([
    ['no live document', 'no-document', (s) => s.documents.clear()],
    ['a document still loading', 'no-document', (s) => (s.document.isLoading = true)],
    ['a destroyed document', 'no-document', (s) => (s.document.isDestroyed = true)],
    ['a document of an older epoch', 'epoch-mismatch', (s) => page(s, { collabLifecycleVersion: 1 })],
    ['an artifact page', 'page-not-eligible', (s) => page(s, { contentType: 'artifact' })],
    ['a held page', 'page-not-eligible', (s) => page(s, { redirectTo: '/elsewhere' })],
    ['a deleted page', 'page-not-eligible', (s) => page(s, { status: 'deleted' })],
  ])('%s is not live', async (_name, reason, arrange) => {
    const s = await setup();
    await arrange(s);
    expect(await s.write(BODY.replace('alpha', 'ALPHA'))).toEqual({ kind: 'not-live', reason });
    expect(s.text()).toBe(BODY);
    expect(s.beginSave).not.toHaveBeenCalled();
  });

  test('an empty body is not live, and a revision that is no longer current is stale', async () => {
    const s = await setup();
    expect(await s.write('')).toEqual({ kind: 'not-live', reason: 'empty-body' });
    expect(await s.write('x', { expectedRevisionId: new Types.ObjectId().toHexString() })).toEqual({ kind: 'stale' });
    expect(s.text()).toBe(BODY);
    expect(s.beginSave).not.toHaveBeenCalled();
  });

  test("a snapshot conflict is recognised by its code, whatever class the host's adapter throws", async () => {
    const s = await setup();
    s.h.persistence.port.readCanonicalRevision = async () => {
      throw Object.assign(new Error('moved'), { code: 'collab-snapshot-conflict' });
    };
    expect(await s.write('x')).toEqual({ kind: 'not-live', reason: 'snapshot-moved' });
    expect(s.text()).toBe(BODY);
  });
});

describe('AC-8: the merge reads and edits the document in one synchronous span', () => {
  test('applyLiveMerge does not return a promise', async () => {
    const s = await setup();
    const prepared = await prepareTheirs({ base: BODY, theirs: BODY.replace('alpha', 'ALPHA') });
    if (prepared.kind !== 'prepared') throw new Error('expected a prepared change');
    const result = applyLiveMerge({ document: s.document, prepared, epoch: 0, actor: { userId: s.ai, pageId: s.pageId } });
    expect(result).not.toBeInstanceOf(Promise);
    expect(result).toMatchObject({ kind: 'applied', document: s.document, epoch: 0 });
    expect(result.kind === 'applied' && result.bytes).toEqual(Y.encodeStateAsUpdate(s.document));
    expect(s.text()).toBe(BODY.replace('alpha', 'ALPHA'));
  });

  test('typing during the preflight is merged; typing during the save stays live but out of the revision', async () => {
    const s = await setup();
    const preflight = hold(s.h.authorization.port, 'probe');
    const saving = hold(s.h.persistence.port, 'prepareRevision');

    const writing = s.write(BODY.replace('charlie', 'CHARLIE'));
    await preflight.started;
    s.type('alpha', 'alpha typed before');
    preflight.release();
    await saving.started;
    s.type('bravo', 'bravo typed after');
    saving.release();
    const result = await writing;

    if (result.kind !== 'saved') throw new Error(`expected saved, got ${result.kind}`);
    expect((await revisionRow(result.revisionId))?.body).toBe('alpha typed before\n\nbravo\n\nCHARLIE\n');
    expect(s.text()).toBe('alpha typed before\n\nbravo typed after\n\nCHARLIE\n');
  });
});

describe('AC-9: failures after the document was edited', () => {
  const change = BODY.replace('alpha', 'ALPHA');

  test.each<CollabSaveErrorCode>(['DB_ERROR', 'RENDERER_FAILED'])('%s leaves the change applied, and sending it again saves it once', async (code) => {
    const s = await setup();
    jest.spyOn(s.h.persistence.port, 'prepareRevision').mockResolvedValueOnce({ kind: 'error', code });

    expect(await s.write(change, { expectedRevisionId: s.revisionId })).toEqual({ kind: 'applied-unsaved', code });
    expect(s.text()).toBe(change);

    let updates = 0;
    s.document.on('update', () => {
      updates += 1;
    });
    await saved(s, await s.write(change, { expectedRevisionId: s.revisionId }));
    expect(updates).toBe(0);
    expect(s.text()).toBe(change);
  });

  test.each<CollabSaveErrorCode>(['CONFLICT', 'PAGE_NOT_FOUND', 'READONLY', 'USER_NOT_FOUND'])('%s is a save conflict', async (code) => {
    const s = await setup();
    s.beginSave.mockResolvedValue({ kind: 'error', code });
    expect(await s.write(change)).toEqual({ kind: 'save-conflict', code });
    expect(s.text()).toBe(change);
  });

  test("after a person's save of the same document wins the race, the write is answered with that revision and not applied twice", async () => {
    const s = await setup();
    const { document, access } = await s.h.open(s.pageId, s.human);
    // The human's connection is on the same live document the write goes to.
    s.documents.set(s.pageId, document);
    const begin = hold(s.h.persistence.port, 'beginSave');
    const writing = s.write(change, { expectedRevisionId: s.revisionId });
    await begin.started;
    const byHuman = await s.h.flow.executeSave({ pageId: s.pageId, userId: s.human, access, document });
    begin.release();
    expect(await writing).toMatchObject({ kind: 'saved', revisionId: byHuman.revisionId });

    const reread = (await revisionRow(byHuman.revisionId))?.body as string;
    const again = await s.write(reread.replace('alpha', 'ALPHA'), { expectedRevisionId: byHuman.revisionId });

    expect(again.kind).toBe('saved');
    expect(document.getText(CONTENT_FIELD).toString()).toBe(change);
  });
});

describe('a page that another replica has open and saves as well', () => {
  /** `s` as set up, and a person editing the same page on another replica: nothing is relayed between the two. */
  async function withOther() {
    const s = await setup();
    const there = createSaveHarness(models);
    const { document, access } = await there.open(s.pageId, s.human);
    const other = {
      text: document.getText(CONTENT_FIELD),
      save: () => there.flow.executeSave({ pageId: s.pageId, userId: s.human, access, document }),
    };
    return { s, other };
  }
  const bodyOf = async (revisionId: string) => (await revisionRow(revisionId))?.body;

  test('a write on the revision it saved reaches this document together with what it saved', async () => {
    const { s, other } = await withOther();
    other.text.insert(0, 'from there\n');
    const theirs = await other.save();
    const body = (await bodyOf(theirs.revisionId)) as string;
    s.type('bravo', 'bravo typing');
    const origins: unknown[] = [];
    s.document.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));

    const { row } = await saved(s, await s.write(body.replace('charlie', 'CHARLIE'), { expectedRevisionId: theirs.revisionId }));

    expect(row.body).toBe('from there\nalpha\n\nbravo typing\n\nCHARLIE\n');
    expect(String(row.parentRevisionId)).toBe(theirs.revisionId);
    // What the other replica saved comes in as its update, not as an edit made here.
    expect(origins[0]).toBe(CHECKPOINT_ORIGIN);
    expect(origins).toHaveLength(2);
  });

  test('a save there between the merge and the pointer is taken in, and the write is saved on top of it', async () => {
    const { s, other } = await withOther();
    let theirs: { revisionId: string } | undefined;
    s.h.persistence.controls.beforePointerCommit = async () => {
      if (theirs) return;
      other.text.insert(0, 'from there\n');
      theirs = await other.save();
    };
    const sent = BODY.replace('charlie', 'CHARLIE');

    const { row } = await saved(s, await s.write(sent, { expectedRevisionId: s.revisionId }));

    expect(row.body).toBe(`from there\n${sent}`);
    expect(String(row.parentRevisionId)).toBe(theirs?.revisionId);
    // The saved body holds more than the writer sent, so its next write is merged against what it sent.
    expect(row.liveWriteBase).toBe(sent);
  });
});

describe('AC-10: the permission is checked right before the document is edited', () => {
  test('a writer who may not edit never reaches the document', async () => {
    const s = await setup();
    s.h.authorization.controls.decide = () => ({ read: 'allow', edit: 'deny-forbidden' });
    expect(await s.write(BODY.replace('alpha', 'ALPHA'))).toEqual({ kind: 'not-live', reason: 'not-authorized' });
    expect(s.text()).toBe(BODY);
  });

  test('a permission lost between the check and the save is a save conflict', async () => {
    const s = await setup();
    s.h.persistence.controls.saveDecision = () => 'deny-forbidden';
    expect(await s.write(BODY.replace('alpha', 'ALPHA'))).toEqual({ kind: 'save-conflict', code: 'READONLY' });
  });
});

describe("AC-21: the writer's own next write is merged against what it sent", () => {
  const SENT = BODY.replace('alpha', 'ALPHA');

  /** A live write on top of unsaved typing: the saved revision holds a line its writer never sent. */
  async function afterLiveWrite() {
    const s = await setup();
    s.type('bravo\n', `bravo\n${TYPED}`);
    const first = await saved(s, await s.write(SENT, { expectedRevisionId: s.revisionId }));
    expect(first.row.body).toBe(BODY_TYPED.replace('alpha', 'ALPHA'));
    expect(first.row.liveWriteBase).toBe(SENT);
    const next = (body: string, overrides: Partial<LiveWriteInput> = {}) => s.write(body, { expectedRevisionId: first.revisionId, ...overrides });
    return { s, next, savedBody: first.row.body as string };
  }

  const count = (text: string, part: string) => text.split(part).length - 1;

  test('(a) continuing from the body it sent keeps the typing', async () => {
    const { s, next } = await afterLiveWrite();
    const { row } = await saved(s, await next(SENT.replace('charlie', 'CHARLIE')));
    expect(row.body).toBe(`ALPHA\n\nbravo\n${TYPED}\nCHARLIE\n`);
  });

  test('(b) continuing from the saved body does not double the typing', async () => {
    const { s, next, savedBody } = await afterLiveWrite();
    await saved(s, await next(savedBody.replace('charlie', 'CHARLIE')));
    expect(count(s.text(), TYPED)).toBe(1);
    expect(s.text()).toContain('CHARLIE');
  });

  test('(c) correcting the typed line from the saved body is applied', async () => {
    const { s, next, savedBody } = await afterLiveWrite();
    await saved(s, await next(savedBody.replace('typed this note', 'typed this short note')));
    expect(s.text()).toBe(`ALPHA\n\nbravo\nhuman typed this short note\n\ncharlie\n`);
  });

  test.each([
    ['(c2) a continuation changing the line next to the typing', SENT.replace('bravo', 'BRAVO')],
    ['(c2) a large rewrite without the typing', Array.from({ length: 2500 }, (_, i) => `new line ${i}`).join('\n')],
  ])('%s is a conflict naming no lines, and the typing stays', async (_name, body) => {
    const { s, next, savedBody } = await afterLiveWrite();
    expect(await next(body)).toEqual({ kind: 'conflict' });
    expect(s.text()).toBe(savedBody);
  });

  test('(c2) a continuation changing the lines on both sides of two typed paragraphs is a conflict and the typing stays', async () => {
    const s = await setup();
    s.type('bravo\n', 'bravo\nhuman paragraph one\n\nhuman paragraph two\n');
    const first = await saved(s, await s.write(SENT, { expectedRevisionId: s.revisionId }));
    const savedBody = s.text();

    const continuation = SENT.replace('bravo', 'BRAVO').replace('charlie', 'CHARLIE');
    expect(await s.write(continuation, { expectedRevisionId: first.revisionId })).toEqual({ kind: 'conflict' });
    expect(s.text()).toBe(savedBody);
  });

  /** About 60,000 characters, every line different. */
  const LONG = `first\n${Array.from({ length: 2_000 }, (_, i) => `line ${i} of a long page, some text\n`).join('')}last\n`;

  /** A live write in the middle of a long page while someone typed at both ends. */
  async function afterLongLiveWrite() {
    const s = await setup(LONG);
    s.type('first\n', 'first\nhuman note at the top\n');
    s.type('last\n', 'last\nhuman note at the end\n');
    const sent = LONG.replace('line 1000 ', 'LINE 1000 ');
    const first = await saved(s, await s.write(sent, { expectedRevisionId: s.revisionId }));
    const typed = (body: string) => body.replace('first\n', 'first\nhuman note at the top\n').replace('last\n', 'last\nhuman note at the end\n');
    expect(s.text()).toBe(typed(sent));
    return { s, sent, typed, revisionId: first.revisionId };
  }

  test('typing at both ends of a long page stays through a change between them and the one after it', async () => {
    const { s, sent, typed, revisionId } = await afterLongLiveWrite();
    const next = sent.replace('line 500 ', 'LINE 500 ');
    await saved(s, await s.write(next, { expectedRevisionId: revisionId }));
    expect(s.text()).toBe(typed(next));
  });

  test('on a long page, a continuation rewriting the lines around the typing without having it is a conflict', async () => {
    const { s, sent, typed, revisionId } = await afterLongLiveWrite();
    expect(await s.write(sent.replace('first', 'FIRST'), { expectedRevisionId: revisionId })).toEqual({ kind: 'conflict' });
    expect(s.text()).toBe(typed(sent));
  });

  test('a continuation of the saved body too far from what was sent merges against the saved body', async () => {
    const s = await setup();
    const paste = Array.from({ length: 1_500 }, (_, i) => `human line ${i}\n`).join('');
    s.type('bravo\n', `bravo\n${paste}`);
    const first = await saved(s, await s.write(SENT, { expectedRevisionId: s.revisionId }));
    const addition = Array.from({ length: 1_000 }, (_, i) => `ai line ${i}\n`).join('');
    const savedBody = first.row.body as string;

    // As far from what was sent, but without the person's lines: refused, and they stay.
    const without = `${SENT.replace('bravo', 'BRAVO')}${Array.from({ length: 2_500 }, (_, i) => `other ${i}\n`).join('')}`;
    expect(await s.write(without, { expectedRevisionId: first.revisionId })).toEqual({ kind: 'conflict' });
    expect(s.text()).toBe(savedBody);

    await saved(s, await s.write(savedBody + addition, { expectedRevisionId: first.revisionId }));
    expect(s.text()).toBe(savedBody + addition);
  });

  test('lines someone deleted do not come back with a continuation that is only compared with the saved body', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}\n`);
    const s = await setup(lines.join(''));
    const removed = lines.slice(20, 70).join('');
    s.type(removed, '');
    const sent = lines.join('').replace('line 5\n', 'LINE 5\n');
    const first = await saved(s, await s.write(sent, { expectedRevisionId: s.revisionId }));
    expect(s.text()).not.toContain('line 40\n');

    // Together with the deletion too far from what was sent, but close enough to the saved body.
    s.type('line 99\n', `line 99\n${Array.from({ length: 1_980 }, (_, i) => `pasted ${i}\n`).join('')}`);
    const before = s.text();
    expect(await s.write(sent.replace('line 90\n', 'LINE 90\n'), { expectedRevisionId: first.revisionId })).toEqual({ kind: 'conflict' });
    expect(s.text()).toBe(before);
  });

  test('a continuation overlapping typing since the save names the lines of the saved revision, not of what it sent', async () => {
    const { s, next, savedBody } = await afterLiveWrite();
    s.type('charlie', 'charlie typed since');
    const result = await next(savedBody.replace('charlie', 'CHARLIE'));
    const revisionId = (await models.Page.collection.findOne({ _id: new Types.ObjectId(s.pageId) }))?.revision?.toString();
    // In the saved body `charlie` is line 6; in what the writer sent before it was line 5.
    expect(result).toEqual({ kind: 'conflict', avoid: { revisionId, lines: [{ start: 5, end: 6 }], truncated: false } });
    expect(revisionId).not.toBe(s.revisionId);
  });

  test.each<[string, (s: Setup) => Partial<LiveWriteInput>]>([
    ['another user', (s) => ({ userId: s.human })],
    ['the same user through another credential', () => ({ editVia: 'pat' })],
  ])('(d) %s read the saved body, so deleting or correcting the typing is applied', async (_name, who) => {
    const removing = await afterLiveWrite();
    await saved(removing.s, await removing.next(removing.savedBody.replace(TYPED, ''), who(removing.s)));
    expect(removing.s.text()).not.toContain(TYPED);

    const correcting = await afterLiveWrite();
    await saved(correcting.s, await correcting.next(correcting.savedBody.replace('typed this note', 'wrote this'), who(correcting.s)));
    expect(correcting.s.text()).toContain('human wrote this\n');
  });

  test('(e) without unsaved typing no liveWriteBase is kept', async () => {
    const s = await setup();
    const { row } = await saved(s, await s.write(SENT));
    expect(row.liveWriteBase).toBeUndefined();
  });

  test('a save carrying a liveWriteBase is never coalesced into another save', async () => {
    const s = await setup();
    s.type('bravo\n', `bravo\n${TYPED}`);
    jest.spyOn(s.h.persistence.port, 'commitPointer').mockResolvedValue({ kind: 'lost' });
    const coalesce = jest.spyOn(s.h.persistence.port, 'tryCoalesce');
    expect(await s.write(SENT)).toEqual({ kind: 'save-conflict', code: 'CONFLICT' });
    expect(coalesce).not.toHaveBeenCalled();
  });
});

describe('the notice of a live write', () => {
  const actor = { user: { id: 'u1', username: 'writer', name: 'Writer', image: null }, toolName: 'Claude Code', via: 'oauth' as const };
  const change = BODY.replace('alpha', 'ALPHA').replace('charlie', 'CHARLIE');

  const withNotices = async (send: (payload: string) => void = () => undefined) => {
    const s = await setup();
    const broadcast = jest.fn(send);
    s.document.broadcastStateless = broadcast;
    return { s, broadcast, write: (body: string, overrides: Partial<LiveWriteInput> = {}) => s.write(body, { actor, ...overrides }) };
  };

  test('goes out once with the writer and where it changed, never the text', async () => {
    const { s, broadcast, write } = await withNotices();
    s.type('bravo\n', `bravo\n${TYPED}`);

    await saved(s, await write(change));

    expect(broadcast).toHaveBeenCalledTimes(1);
    const payload = broadcast.mock.calls[0][0];
    expect(JSON.parse(payload)).toMatchObject({ kind: 'crowi:live-edit', actor, total: 2 });
    expect(JSON.parse(payload).spans).toHaveLength(2);
    for (const word of ['ALPHA', 'CHARLIE', 'bravo', 'human typed']) expect(payload).not.toContain(word);
  });

  test('a write that changes nothing and a refused overlap send none', async () => {
    const { s, broadcast, write } = await withNotices();
    await saved(s, await write(BODY));
    s.type('bravo', 'bravo typing');
    expect((await write(BODY.replace('bravo', 'BRAVO'))).kind).toBe('conflict');
    expect(broadcast).not.toHaveBeenCalled();
  });

  test('goes out when the change is in the document but its save failed', async () => {
    const { s, broadcast, write } = await withNotices();
    jest.spyOn(s.h.persistence.port, 'prepareRevision').mockResolvedValueOnce({ kind: 'error', code: 'DB_ERROR' });
    expect(await write(change)).toEqual({ kind: 'applied-unsaved', code: 'DB_ERROR' });
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  test.each<[string, () => void]>([
    [
      'computing the change',
      () => {
        jest.spyOn(liveChangeRuns, 'describeLiveChange').mockImplementationOnce(() => {
          throw new Error('describe failed');
        });
      },
    ],
    ['sending it', () => undefined],
  ])('a failure %s leaves the write and the snapshot saved as without a notice', async (name, arrange) => {
    const plain = await setup();
    const expected = await saved(plain, await plain.write(change));

    const { s, broadcast, write } = await withNotices(() => {
      if (name === 'sending it') throw new Error('send failed');
    });
    arrange();
    const { row } = await saved(s, await write(change));

    expect(row.body).toBe(expected.row.body);
    expect(s.text()).toBe(change);
    expect(broadcast.mock.calls.length).toBe(name === 'sending it' ? 1 : 0);
  });
});

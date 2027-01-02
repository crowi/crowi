/** Runs one operation sequence against real servers, and checks what has to hold while it runs and once it has settled. */
import { randomUUID } from 'node:crypto';
import type { FuzzPageState } from 'src/collab/realtime-fuzz-test-support';
import { Generation, gapsOf, lineStartsOf, quote, removableFrom, Violation, type ViolationKind, wordsOf, wordText } from './model';
import { describeStep, PEOPLE, type Schedule, type Step } from './schedule';
import { Browser, type Fleet, INVALIDATION_MS, listenersOf, RETRY_MS, type Server, ServerGone, type Store, type StoredPage } from './world';

/** Generous: a loaded machine is slow, and nothing here waits by the clock for something that did not happen. */
const PATIENCE_MS = 20_000;

/** The api's answer to a write that a save got in before. Nothing of it is in the page. */
const OVERTAKEN = 'The page was changed while this request was being applied';

/** Checkpoint attempts after which one that nobody waits for any more counts as endless. Each waits twice as long as the last. */
const ENDLESS_ATTEMPTS = 5;

export interface RunContext {
  fleet: Fleet;
  store: Store;
  redisUrl: string;
  userId: string;
  /** Whom the tool writes as. Nobody else does: the servers take a writer that sends what it sent before for one that did not read the page again. */
  toolUserId: string;
  /** Kinds of failure to pass over, to look for others behind a known one. */
  ignore?: ReadonlySet<ViolationKind>;
}

export interface RunResult {
  violation: { kind: ViolationKind | 'error'; detail: string } | null;
  /** What happened, one line per step and per finding. */
  log: string[];
  stderr: Record<string, string>;
  ms: number;
  pageId: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface SaveAnswer {
  kind: string;
  revisionId?: string;
  code?: string;
}

/** A write from outside the editor: the body it `makes`, or what it `keeps` of the page, with or without the unsaved edits. */
interface WriteRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  key?: boolean;
  makes?: string;
  keeps?: 'saved' | 'unsaved';
}

class Run {
  private readonly log: string[] = [];
  private readonly started = Date.now();
  private servers: Server[] = [];
  private readonly used = new Set<Server>();
  /** Where each server's output stood when this run began to use it. */
  private readonly printed = new Map<Server, number>();
  private readonly dropsBefore = new Map<Server, number>();
  private readonly refusedBefore = new Map<Server, number>();
  private pageId = '';
  private readonly people: Array<Browser | null> = Array.from({ length: PEOPLE }, () => null);
  private readonly generations = new Map<number, Generation>();
  private epoch = 0;
  private trashed = false;
  private redisWasCut = false;
  /** Somebody left before the answer to a save came. */
  private unheard = false;
  private moves = 0;
  /** Writes from outside the editor and process ends take turns; everything else runs beside them. */
  private turn: Promise<void> = Promise.resolve();
  private writing = false;
  private readonly writtenAt = new WeakMap<Server, number>();
  private readonly savesAccepted: number[] = [];
  /** What the tool sent last, and the Revision it was told its write made. */
  private sentByTool: { revisionId: string; body: string } | null = null;
  /**
   * What was sent from outside the editor and refused because a save got in first. The Revision made for it stays in the
   * history: `Page.updatePage` does not take it back, as a save from the editor does.
   */
  private readonly refusedBodies = new Set<string>();
  private readonly personTurn: Array<Promise<void>> = Array.from({ length: PEOPLE }, () => Promise.resolve());

  constructor(
    private readonly schedule: Schedule,
    private readonly context: RunContext,
  ) {}

  private use(server: Server): void {
    this.used.add(server);
    this.printed.set(server, server.harness.stderr().length);
  }

  private async countDrops(): Promise<void> {
    for (const [server, state] of await this.states()) this.dropsBefore.set(server, state.databaseDrops);
  }

  private note(line: string): void {
    this.log.push(`${String(Date.now() - this.started).padStart(6)} ${line}`);
  }

  private report(violation: Violation): void {
    if (this.context.ignore?.has(violation.kind)) {
      this.note(`passed over ${violation.message}`);
      return;
    }
    throw violation;
  }

  private async storedPage(): Promise<StoredPage> {
    const stored = await this.context.store.page(this.pageId);
    if (stored.checkpoint === '' && stored.body !== '') {
      this.report(new Violation('empty-checkpoint', `generation ${stored.epoch} has a checkpoint without text over ${quote(stored.body)}`));
    }
    return stored;
  }

  private check(run: () => void): void {
    try {
      run();
    } catch (err) {
      if (err instanceof Violation) this.report(err);
      else throw err;
    }
  }

  private generation(epoch: number): Generation {
    let generation = this.generations.get(epoch);
    if (!generation) {
      generation = new Generation(epoch);
      this.generations.set(epoch, generation);
    }
    return generation;
  }

  private server(on: number): Server {
    return this.servers[on % this.servers.length];
  }

  private async until(what: string, kind: ViolationKind, done: () => boolean | Promise<boolean>, patience = PATIENCE_MS): Promise<boolean> {
    const deadline = Date.now() + patience;
    for (;;) {
      if (await done()) return true;
      this.checkAlive();
      if (Date.now() > deadline) {
        this.report(new Violation(kind, `timed out waiting until ${what}`));
        return false;
      }
      await sleep(10);
    }
  }

  private checkAlive(): void {
    for (const server of this.used) {
      if (server.gone && !server.expected) {
        // Past the ignore list: nothing after this could be trusted.
        throw new Violation('crashed', `${server.name} ended by itself (${server.exit}): ${server.harness.stderr().slice(-2000)}`);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // People
  // ---------------------------------------------------------------------------------------------

  /** Takes over what the servers have confirmed since the last look. */
  private hear(): void {
    for (const browser of this.people) if (browser) this.hearFrom(browser);
  }

  private hearFrom(browser: Browser): void {
    if (!browser.confirmed) return;
    const generation = this.generation(browser.epoch);
    generation.confirmed(browser.words, browser.deletions);
    // A confirmed document and the server's have the same text, but for what is on its way to the browser.
    if (!browser.server?.gone) generation.seen(browser.text.toString());
    browser.words.clear();
    browser.deletions.clear();
  }

  private leave(who: number): void {
    const browser = this.people[who];
    if (!browser) return;
    this.hearFrom(browser);
    this.generation(browser.epoch).abandoned(browser.words, browser.deletions);
    this.people[who] = null;
    browser.destroy();
  }

  private async loadPage(who: number, on: number, readonly: boolean): Promise<Browser | null> {
    this.leave(who);
    const server = this.server(on);
    const minted = await server.call<{ epoch: number; token: string } | null>('fuzz.mint', { pageId: this.pageId, userId: this.context.userId, readonly });
    if (!minted) return null;
    const browser = new Browser(this.pageId, minted.epoch, minted.token, readonly);
    this.people[who] = browser;
    browser.connect(server);
    await this.synced(browser);
    return browser;
  }

  private async synced(browser: Browser): Promise<boolean> {
    const deadline = Date.now() + PATIENCE_MS;
    while (browser.connected && !browser.confirmed && Date.now() < deadline) await sleep(5);
    this.hearFrom(browser);
    if (browser.connected && !browser.confirmed && !browser.server?.gone) {
      this.report(new Violation('cannot-open', `${browser.server?.name} keeps a connection without confirming what was typed over it`));
    }
    return browser.synced;
  }

  /** The person's open editor, opened (again) if it is not. A tab that only lost its connection keeps its document. */
  private async editorOf(who: number, on = who): Promise<Browser | null> {
    const browser = this.people[who];
    if (browser && !browser.readonly && !browser.stopped) {
      if (browser.connected) return browser;
      browser.connect(this.server(on));
      await this.synced(browser);
      if (browser.connected) return browser;
      if (!browser.stopped) return null;
    }
    const opened = await this.loadPage(who, on, false);
    return opened?.synced ? opened : null;
  }

  private type(browser: Browser, step: number, at: number, count: number, filler: number, asOne: boolean): void {
    const generation = this.generation(browser.epoch);
    const gaps = gapsOf(browser.text.toString());
    let place = gaps.length > 0 ? gaps[Math.min(gaps.length - 1, Math.floor(at * gaps.length))] : 0;
    const words = Array.from({ length: count }, (_, i) => `${step}.${i}`);
    for (const id of words) {
      generation.typed(id);
      browser.words.add(id);
    }
    const pieces = words.map((id) => wordText(id, filler));
    browser.edit(() => {
      for (const piece of asOne ? [pieces.join('')] : pieces) {
        browser.text.insert(place, piece);
        place += piece.length;
      }
    });
  }

  private erase(browser: Browser, at: number, count: number): void {
    const generation = this.generation(browser.epoch);
    const text = browser.text.toString();
    const gaps = gapsOf(text).filter((gap) => text[gap] === '{');
    if (gaps.length === 0) return;
    const first = Math.min(gaps.length - 1, Math.floor(at * gaps.length));
    const from = gaps[first];
    const to = first + count < gaps.length ? gaps[first + count] : text.length;
    for (const id of wordsOf(text.slice(from, to))) {
      generation.deleted(id);
      browser.deletions.add(id);
      browser.erased.add(id);
    }
    browser.edit(() => browser.text.delete(from, to - from));
    if (browser.text.length === 0) generation.emptied();
  }

  private async save(browser: Browser, typing: (() => void) | null): Promise<void> {
    const generation = this.generation(browser.epoch);
    const server = browser.server as Server;
    const faulty = server.failing.size > 0;
    const sent = wordsOf(browser.text.toString()).filter((id) => !generation.isDeleted(id));
    const erased = [...browser.erased];
    const from = browser.answers.length;
    const acceptedBefore = this.savesAccepted.length;
    let disturbed = this.writing || Date.now() - (this.writtenAt.get(server) ?? 0) < INVALIDATION_MS * 3;
    browser.provider?.sendStateless(JSON.stringify({ kind: 'crowi:save' }));
    typing?.();
    const answerOf = (): string | undefined => browser.answers.slice(from).find((payload) => payload.includes('crowi:save'));
    const deadline = Date.now() + PATIENCE_MS;
    const waiting = (): boolean => browser.connected && browser.server === server;
    while (!answerOf() && waiting() && Date.now() < deadline) {
      disturbed ||= this.writing;
      await sleep(5);
    }
    const payload = answerOf();
    this.hearFrom(browser);
    if (!payload) {
      this.unheard = true;
      this.checkAlive();
      if (waiting()) this.report(new Violation('save-unanswered', `no answer from ${server.name}`));
      return;
    }
    const answer = JSON.parse(payload) as SaveAnswer;
    if (answer.kind !== 'crowi:save-ok' || !answer.revisionId) {
      const stored = await this.storedPage();
      disturbed ||= this.writing || stored.epoch !== browser.epoch;
      const empty = browser.text.toString() === '' || sent.length === 0;
      // A save gives up after others got in first a few times: other saves, or, on a slow database, the checkpoints of
      // what is being typed. The saves at the end, one after the other, have no such excuse.
      const crowded = this.savesAccepted.length - acceptedBefore >= 3 || (answer.code === 'DB_ERROR' && this.servers.some((one) => one.slowed));
      this.note(`  save refused: ${answer.code}`);
      if (disturbed || faulty || server.failing.size > 0 || server.gone || empty || crowded) return;
      this.report(new Violation('save-refused', `${server.name} answered ${answer.code} to an editor of the current generation (${browser.epoch})`));
      return;
    }
    this.savesAccepted.push(Date.now());
    const revision = await this.context.store.revision(answer.revisionId);
    if (!revision) throw new Violation('save-content', `Revision ${answer.revisionId} was announced and does not exist`);
    const words = new Set(wordsOf(revision.body));
    this.check(() => generation.checkShape(revision.body, `Revision ${answer.revisionId}`));
    const missing = sent.filter((id) => !words.has(id) && !generation.isDeleted(id));
    if (missing.length > 0) {
      this.report(
        new Violation(
          'save-content',
          `${missing.map((id) => `{${id}}`).join(' ')} was on the screen when the save was sent, and is not in the Revision: ${quote(revision.body)}`,
        ),
      );
    }
    const kept = erased.filter((id) => words.has(id));
    if (kept.length > 0) {
      this.report(new Violation('save-content', `${kept.map((id) => `{${id}}`).join(' ')} was deleted before the save was sent, and is in the Revision`));
    }
    await this.checkAgainstParent(generation, revision, answer.revisionId);
    generation.refilled(revision.body);
    generation.revisions.add(answer.revisionId);
  }

  /** A Revision may only lack what someone deleted from the one before it. */
  private async checkAgainstParent(generation: Generation, revision: { body: string; parent: string | null }, id: string): Promise<void> {
    if (!revision.parent || revision.parent === id || !generation.revisions.has(revision.parent)) return;
    const parent = await this.context.store.revision(revision.parent);
    if (!parent) return;
    const words = new Set(wordsOf(revision.body));
    // A move takes over the stored text, in which a word of the saved body may already have been deleted.
    const missing = wordsOf(parent.body).filter((word) => generation.words.has(word) && !words.has(word) && !generation.isDeleted(word));
    if (missing.length === 0) return;
    this.report(
      new Violation(
        'save-content',
        `${missing.map((word) => `{${word}}`).join(' ')} was saved in the Revision before this one, and nobody deleted it: ${quote(revision.body)}`,
      ),
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Writes from outside the editor
  // ---------------------------------------------------------------------------------------------

  private exclusively(run: () => Promise<void>): Promise<void> {
    const next = this.turn.then(run);
    this.turn = next.catch(() => undefined);
    return next;
  }

  private async write(on: number, request: (stored: StoredPage) => Promise<WriteRequest | null>): Promise<boolean> {
    const server = this.server(on);
    const before = await this.storedPage();
    const old = this.generation(before.epoch);
    const asked = await request(before);
    if (!asked) return false;
    const { method, path, makes } = asked;
    this.writing = true;
    try {
      const response = await server.call<{ status: number; body: string }>('fuzz.request', {
        method,
        path,
        body: asked.body,
        userId: this.context.userId,
        key: asked.key ? randomUUID() : undefined,
        replaces: true,
      });
      const after = await this.storedPage();
      if (response.status !== 200) {
        this.note(`  ${method} ${path}: ${response.status} ${response.body.slice(0, 200)}`);
        if (makes !== undefined && response.body.includes(OVERTAKEN)) this.refusedBodies.add(makes);
        // Another write got in first: the caller is told, and nothing may have changed. On its own it has to work.
        if (after.epoch !== before.epoch || this.schedule.mode === 'serial') {
          this.report(new Violation('write-failed', `${method} ${path} answered ${response.status} ${response.body.slice(0, 300)}`));
        }
        return false;
      }
      if (after.epoch <= before.epoch) {
        this.report(new Violation('write-failed', `${method} ${path} did not start a new generation`));
        return true;
      }
      // An editor may have saved on top of a new body already.
      const written = makes === undefined ? null : ((await this.context.store.writtenBody(after.revisionId)) ?? '');
      const carried = written ?? (asked.keeps === 'unsaved' ? after.base : after.body);
      const generation = this.generation(after.epoch);
      generation.startWith(carried, after.revisionId);
      this.epoch = after.epoch;
      this.note(`  generation ${after.epoch}: ${quote(carried)}`);
      if (written !== null && written !== makes) {
        this.report(new Violation('write-failed', `${method} ${path} was sent ${quote(makes as string)} and stored ${quote(written)}`));
      }
      this.check(() => generation.checkShape(carried, `what ${method} ${path} left`));
      // A save that got in between the first look and the write may have taken a word out of the body, after somebody deleted it.
      const had = written !== null ? '' : asked.keeps === 'unsaved' ? before.base : before.body;
      const sameBody = after.revisionId === before.revisionId;
      const missing = wordsOf(had).filter((id) => !wordsOf(carried).includes(id) && !((asked.keeps === 'unsaved' || !sameBody) && old.isDeleted(id)));
      if (missing.length > 0) this.report(new Violation('lost', `${method} ${path} dropped ${missing.map((id) => `{${id}}`).join(' ')}, which were stored`));
      return true;
    } finally {
      this.writing = false;
      this.writtenAt.set(server, Date.now());
    }
  }

  /** A change to the saved body, sent as the whole body. It has to leave everything else alone, saved or not. */
  private async editByTool(step: Extract<Step, { op: 'edit' }>): Promise<void> {
    const server = this.server(step.on);
    const before = await this.storedPage();
    const old = this.generation(before.epoch);
    const remembered = this.sentByTool?.revisionId === before.revisionId ? this.sentByTool.body : null;
    const from = step.recall && remembered !== null ? remembered : before.body;
    // What was merged into the tool's last write is not taken out on its word: nothing tells whether it read that.
    const sentWords = before.sent === null ? null : new Set(wordsOf(before.sent));
    const pick = <T>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(step.at * list.length))];
    const removable = step.remove ? removableFrom(from) : [];
    const removed = removable.length > 0 && wordsOf(from).length > 1 ? pick(removable) : null;
    const added = removed ? [] : [`a${step.n}`];
    const at = pick(lineStartsOf(from));
    const makes = removed ? `${from.slice(0, removed.from)}${from.slice(removed.to)}` : `${from.slice(0, at)}{${added[0]}}\n${from.slice(at)}`;
    const erased = removed ? [removed.id] : [];
    const live = (await server.state(this.pageId)).text;
    for (const id of added) old.typed(id);
    const erasing = erased.filter((id) => !old.isDeleted(id));
    for (const id of erasing) old.deleted(id);

    const disturbed = Date.now() - (this.writtenAt.get(server) ?? 0) < INVALIDATION_MS * 3;
    const send = () =>
      server.call<{ status: number; body: string }>('fuzz.request', {
        method: 'PUT',
        path: '/pages',
        body: { page_id: this.pageId, body: makes, revision_id: before.revisionId },
        userId: this.context.toolUserId,
      });
    let response = await send();
    const first = response;
    // Applied and not saved: the same request again saves it, and may not apply it twice.
    if (response.status === 503) response = await send();
    const after = await this.storedPage();
    this.note(`  sent ${quote(makes)}: ${response.status}${response.status === 200 ? '' : ` ${response.body.slice(0, 200)}`}`);

    if (response.status !== 200) {
      const overtaken = response.body.includes(OVERTAKEN);
      if (overtaken) this.refusedBodies.add(makes);
      const conflict = response.body.includes('PAGE_LIVE_EDIT_CONFLICT');
      if (response === first && (conflict || overtaken)) {
        old.refused(
          added,
          erasing.filter((id) => !this.people.some((browser) => browser?.deletions.has(id))),
        );
      } else {
        old.abandoned(added, erasing);
      }
      if (after.epoch !== before.epoch) {
        this.report(new Violation('write-failed', `an edit started generation ${after.epoch} and answered ${response.status} ${response.body.slice(0, 300)}`));
        return;
      }
      // Turned down because of edits nobody saved, which there have to be; or the change before it was merged with some.
      const saved = before.body.replace(/\r\n/g, '\n');
      const liveAfter = server.gone ? null : (await server.state(this.pageId)).text;
      const unsaved = [live, liveAfter, before.base, after.base].some((text) => text !== null && text !== saved);
      if (conflict && (unsaved || sentWords !== null)) return;
      if (this.schedule.mode === 'concurrent' || disturbed || server.failing.size > 0) return;
      this.report(new Violation('write-failed', `an edit answered ${response.status} ${response.body.slice(0, 300)}`));
      return;
    }
    const revisionId = (JSON.parse(response.body) as { page: { revision: { _id: string } } }).page.revision._id;
    const revision = await this.context.store.revision(revisionId);
    if (!revision) throw new Violation('write-failed', `Revision ${revisionId} was answered to an edit and does not exist`);
    this.sentByTool = { revisionId, body: makes };
    const words = new Set(wordsOf(revision.body));
    const keptAnyway = sentWords ? erasing.filter((id) => words.has(id) && !sentWords.has(id)) : [];
    old.refused([], keptAnyway);

    const replaced = after.epoch > before.epoch;
    const generation = this.generation(after.epoch);
    if (replaced) {
      old.abandoned(added, erasing);
      const written = (await this.context.store.writtenBody(after.revisionId)) ?? '';
      generation.startWith(written, after.revisionId);
      this.epoch = after.epoch;
      this.writtenAt.set(server, Date.now());
      this.note(`  generation ${after.epoch}: ${quote(written)}`);
    } else {
      old.confirmed(
        added,
        erasing.filter((id) => !keptAnyway.includes(id)),
      );
    }
    this.check(() => generation.checkShape(revision.body, `Revision ${revisionId} of an edit`));
    const missing = added.filter((id) => !words.has(id) && !(generation.isDeleted(id) && !replaced));
    const dropped = wordsOf(before.body).filter((id) => !words.has(id) && !erased.includes(id) && (replaced || !old.isDeleted(id)));
    const kept = erasing.filter((id) => words.has(id) && !keptAnyway.includes(id));
    if (missing.length + dropped.length + kept.length > 0) {
      const named = (what: string, ids: string[]): string => (ids.length > 0 ? ` ${what} ${ids.map((id) => `{${id}}`).join(' ')}` : '');
      const wrong = `${named('misses', missing)}${named('dropped', dropped)}${named('kept', kept)}`;
      this.report(new Violation('save-content', `the Revision of an edit${wrong}: ${quote(revision.body)}`));
    }
    if (replaced) return;
    this.savesAccepted.push(Date.now());
    generation.refilled(revision.body);
    generation.revisions.add(revisionId);
  }

  // ---------------------------------------------------------------------------------------------
  // Processes, and the journal
  // ---------------------------------------------------------------------------------------------

  private async states(): Promise<Map<Server, FuzzPageState>> {
    const states = new Map<Server, FuzzPageState>();
    await Promise.all(
      this.servers.map(async (server) => {
        if (!server.gone) states.set(server, await server.state(this.pageId));
      }),
    );
    this.hear();
    for (const state of states.values()) {
      if (state.text === null || state.epoch === null) continue;
      this.generation(state.epoch).seen(state.text);
      if (state.text === '') this.generation(state.epoch).emptied();
    }
    return states;
  }

  /** Which words the database has: in the checkpoint or body a load starts from, and in those or a journal row. */
  private async inDatabase(): Promise<{ stored: StoredPage; base: (id: string) => boolean; anywhere: (id: string) => boolean }> {
    // The rows first: a store in between moves them into the checkpoint, and read the other way round they would be in neither.
    const rows = (await this.context.store.journalRows(this.pageId)).filter((row) => row.epoch === this.epoch);
    const stored = await this.storedPage();
    const words = new Set(wordsOf(stored.base));
    const base = (id: string): boolean => words.has(id);
    return { stored, base, anywhere: (id) => base(id) || rows.some((row) => row.payload.includes(`{${id}}`)) };
  }

  /** What was confirmed before this call is safe from a SIGKILL, once every append begun by then has landed. */
  private async noteKept(): Promise<void> {
    this.hear();
    const epoch = this.epoch;
    const generation = this.generation(epoch);
    const words = [...generation.words].filter(([, word]) => word.inserted === 'received').map(([id]) => id);
    const deletions = [...generation.words].filter(([, word]) => word.deleted === 'received').map(([id]) => id);
    const states = await this.states();
    if ([...states.values()].some((state) => state.appending > 0)) return;
    const refused = [...states].some(([server, state]) => state.appendsRefused > (this.refusedBefore.get(server) ?? 0));
    const { stored, anywhere } = await this.inDatabase();
    if (stored.epoch !== epoch || this.epoch !== epoch) return;
    for (const [server, state] of states) this.refusedBefore.set(server, state.appendsRefused);
    generation.settled(words, deletions, refused, anywhere);
    if (stored.checkpoint) generation.refilled(stored.checkpoint);
  }

  /** What a process that is gone had confirmed and not stored is lost, and what only the journal has will not stay. */
  private async countLosses(): Promise<void> {
    const { base, anywhere } = await this.inDatabase();
    this.check(() => this.generation(this.epoch).killed(anywhere, base));
  }

  private async endServer(on: number, comeBack: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    const at = on % this.servers.length;
    const old = this.servers[at];
    this.context.fleet.prepare(old.hasRedis);
    if (signal === 'SIGKILL') await this.noteKept();
    const failing = old.failing.size > 0;
    try {
      await old.end(signal);
    } catch (err) {
      if (!(err instanceof Violation)) throw err;
      this.report(err);
    }
    if (signal === 'SIGTERM' && old.exit !== 0) {
      this.report(new Violation('crashed', `${old.name} ended with ${old.exit} on SIGTERM: ${old.harness.stderr().slice(-2000)}`));
    }
    const cutOff = this.people.filter((browser): browser is Browser => browser !== null && browser.server === old);
    for (const browser of cutOff) {
      this.hearFrom(browser);
      browser.disconnect();
    }
    // On SIGTERM everything is stored, unless the database refuses: the store is tried once more and then left to the journal.
    if (signal === 'SIGKILL' || failing) await this.countLosses();
    // The proxy in front of the servers picks another one, or people wait for this one to come back.
    const target = comeBack % this.servers.length;
    const comeTo = async (server: Server): Promise<void> => {
      for (const browser of cutOff) {
        if (browser.stopped || browser.connected || !this.people.includes(browser)) continue;
        browser.connect(server);
        await this.synced(browser);
      }
    };
    if (target !== at) await comeTo(this.servers[target]);
    const server = await this.context.fleet.replace(old);
    this.servers[at] = server;
    this.use(server);
    if (target === at) await comeTo(server);
  }

  /** Waits until no process has anything left to store for the page. Assumes that no fault is armed. */
  private async storesDone(): Promise<boolean> {
    const deadline = Date.now() + PATIENCE_MS;
    const before = await this.states();
    for (;;) {
      const states = await this.states();
      const busy = [...states].some(([server, state]) => {
        if (state.storing || state.appending > 0) return true;
        if (!state.checkpointOpen || gaveUp(state)) return false;
        const attempts = state.checkpoints - (before.get(server)?.checkpoints ?? 0);
        if (attempts < ENDLESS_ATTEMPTS) return true;
        this.report(new Violation('checkpoint-endless', `${server.name} still tries to store the page after ${attempts} attempts with nothing in the way`));
        return false;
      });
      if (!busy) return true;
      if (Date.now() > deadline) return false;
      await sleep(15);
    }
  }

  private async hour(): Promise<void> {
    for (const server of this.servers) await server.heal();
    if (!(await this.storesDone())) {
      this.note('  skipped: a store is still running');
      return;
    }
    // A document that is not released although nobody has it open is for the end of the run to report.
    for (const deadline = Date.now() + 3000; Date.now() < deadline; await sleep(15)) {
      if ([...(await this.states()).values()].every((state) => state.text === null || state.connections > 0)) break;
    }
    if (!(await this.storesDone())) return;
    const states = [...(await this.states()).values()].filter((state) => state.epoch === this.epoch && state.text !== null);
    const live = new Set(states.flatMap((state) => wordsOf(state.text as string)));
    const stored = await this.storedPage();
    const base = new Set(wordsOf(stored.base));
    const generation = this.generation(this.epoch);
    const emptied = states.length > 0 ? live.size === 0 : [...generation.words.keys()].every((id) => generation.isDeleted(id));
    await this.context.store.expireJournal(this.pageId, this.epoch);
    this.check(() =>
      generation.journalExpired(
        (id) => live.has(id),
        (id) => base.has(id),
        emptied,
      ),
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------------------------------

  private lookAtScreens(): void {
    for (const [who, browser] of this.people.entries()) {
      if (!browser) continue;
      const text = browser.text.toString();
      if (text === '' && browser.synced) this.generation(browser.epoch).emptied();
      this.check(() => this.generation(browser.epoch).checkShape(text, `screen of person ${who}`));
    }
  }

  private async step(step: Step): Promise<void> {
    const serial = this.schedule.mode === 'serial';
    switch (step.op) {
      case 'open':
        await this.loadPage(step.who, step.on, step.readonly === true);
        return;
      case 'type':
      case 'paste': {
        let browser = this.people[step.who];
        if (step.op === 'type' && step.offline && browser && !browser.stopped && !browser.readonly && browser.everSynced) {
          browser.disconnect();
        } else {
          browser = await this.editorOf(step.who);
        }
        if (!browser) return;
        this.type(browser, step.n, step.at, step.count, step.filler, step.op === 'paste');
        if (serial && browser.connected) await this.synced(browser);
        return;
      }
      case 'delete': {
        const browser = await this.editorOf(step.who);
        if (!browser) return;
        this.erase(browser, step.at, step.count);
        if (serial) await this.synced(browser);
        return;
      }
      case 'clear': {
        const browser = await this.editorOf(step.who);
        if (!browser) return;
        this.erase(browser, 0, Number.MAX_SAFE_INTEGER);
        if (serial) await this.synced(browser);
        return;
      }
      case 'save': {
        const browser = await this.editorOf(step.who);
        if (!browser) return;
        await this.save(browser, step.typing ? () => this.type(browser, step.n, 0, 1, 1, false) : null);
        return;
      }
      case 'close':
        this.leave(step.who);
        return;
      case 'leaveAll':
        for (let who = 0; who < PEOPLE; who += 1) this.leave(who);
        return;
      case 'typeClose': {
        const browser = await this.editorOf(step.who);
        if (!browser) return;
        this.type(browser, step.n, step.at, 1, 1, false);
        if (step.acked) await this.synced(browser);
        this.leave(step.who);
        return;
      }
      case 'reconnect': {
        const browser = this.people[step.who];
        if (!browser || browser.stopped || !browser.everSynced) return;
        browser.disconnect();
        browser.connect(this.server(step.on));
        await this.synced(browser);
        return;
      }
      case 'write':
        await this.exclusively(async () => {
          if (this.trashed) return;
          const word = wordText(`x${step.n}.0`, 2);
          await this.write(step.on, async (stored) => {
            const makes = step.append ? `${stored.body}${word}` : `${word}${wordText(`x${step.n}.1`, 1)}`;
            return { method: 'PUT', path: '/pages', body: { page_id: this.pageId, body: makes, revision_id: stored.revisionId }, makes };
          });
        });
        return;
      case 'edit':
        await this.exclusively(async () => {
          if (!this.trashed) await this.editByTool(step);
        });
        return;
      case 'revert':
        await this.exclusively(async () => {
          if (this.trashed) return;
          await this.write(step.on, async () => {
            const history = await this.context.store.history(this.pageId);
            const target = history[Math.min(step.back, history.length - 1)];
            // No Revision can be made with an empty body, which only an empty page starts from.
            const makes = (await this.context.store.revision(target))?.body;
            if (!makes) return null;
            return { method: 'POST', path: '/pages/revert-to-revision', body: { page_id: this.pageId, revision_id: target }, makes };
          });
        });
        return;
      case 'move':
        await this.exclusively(async () => {
          if (this.trashed) return;
          this.moves += 1;
          const to = `/collab-fuzz/${this.pageId}-${this.moves}`;
          await this.write(step.on, async (stored) => ({
            method: 'POST',
            path: '/pages/rename',
            body: { page_id: this.pageId, new_path: to, revision_id: stored.revisionId },
            key: true,
            keeps: 'unsaved',
          }));
        });
        return;
      case 'trash':
        await this.exclusively(async () => {
          if (this.trashed) return;
          this.trashed = await this.write(step.on, async (stored) => ({
            method: 'DELETE',
            path: '/pages',
            body: { page_id: this.pageId, revision_id: stored.revisionId },
            key: true,
            keeps: 'saved',
          }));
        });
        return;
      case 'restore':
        await this.exclusively(() => this.restore(step.on));
        return;
      case 'redisCut':
        this.redisWasCut = true;
        this.server(step.on).cutRedis();
        return;
      case 'redisBack':
        this.server(step.on).restoreRedis();
        return;
      case 'term':
        await this.exclusively(() => this.endServer(step.on, step.comeBack, 'SIGTERM'));
        return;
      case 'kill':
        await this.exclusively(() => this.endServer(step.on, step.comeBack, 'SIGKILL'));
        return;
      case 'slow':
        await this.server(step.on).fault(step.point, { delayMs: step.ms });
        return;
      case 'fail':
        await this.server(step.on).fault(step.point, { fail: step.times });
        return;
      case 'heal':
        await this.server(step.on).heal();
        return;
      case 'hour':
        await this.exclusively(() => this.hour());
        return;
      case 'wait':
        await sleep(step.ms);
        return;
    }
  }

  private async restore(on: number): Promise<void> {
    if (!this.trashed) return;
    const restored = await this.write(on, async () => ({ method: 'POST', path: '/pages/revert', body: { page_id: this.pageId }, key: true, keeps: 'saved' }));
    this.trashed = !restored;
  }

  private async runSerial(): Promise<void> {
    for (const step of this.schedule.steps) {
      this.note(describeStep(step));
      await this.step(step);
      this.checkAlive();
      this.lookAtScreens();
      await this.noteKept();
    }
  }

  private async runConcurrent(): Promise<void> {
    const running = new Set<Promise<void>>();
    let failure: unknown;
    let last: Promise<void> = Promise.resolve();
    const launch = (run: () => Promise<void>): void => {
      const one = run().catch((err: unknown) => {
        // A call to a process that a `term` or a `kill` beside it ended.
        if (err instanceof ServerGone) return;
        failure ??= err;
      });
      last = one;
      running.add(one);
      void one.finally(() => running.delete(one));
    };
    for (const step of this.schedule.steps) {
      if (step.after) await last;
      if (failure) break;
      this.note(describeStep(step));
      if (step.op === 'hour') {
        // An hour passes for everyone: whatever was begun is over by then.
        await Promise.all(running);
        await this.step(step);
      } else if (step.op === 'wait') {
        await sleep(step.ms);
      } else if ('who' in step) {
        const turn = this.personTurn[step.who].then(() => this.step(step));
        this.personTurn[step.who] = turn.catch(() => undefined);
        launch(() => turn);
      } else {
        launch(() => this.step(step));
      }
      await sleep(step.gap);
      this.checkAlive();
      this.lookAtScreens();
    }
    await Promise.all(running);
    if (failure) throw failure;
  }

  // ---------------------------------------------------------------------------------------------
  // The end: everything heals, and then it all has to add up
  // ---------------------------------------------------------------------------------------------

  /** The text everyone with the page open has, once all of them have the same one; null if nobody has it open. */
  private async converged(where: string): Promise<string | null> {
    let texts: string[] = [];
    let seen = '';
    await this.until(
      `all screens and servers show one text (${where})`,
      'diverged',
      async () => {
        const open = this.people.filter((browser): browser is Browser => browser !== null && !browser.stopped);
        // An old generation is closed by the periodic re-check, and a dropped connection comes back.
        for (const browser of open) if (!browser.connected) browser.connect(this.servers[0]);
        const states = [...(await this.states()).entries()].filter(([, state]) => state.text !== null && (state.connections > 0 || state.epoch === this.epoch));
        const settled =
          open.every((browser) => browser.confirmed && browser.epoch === this.epoch) &&
          states.every(([, state]) => state.epoch === this.epoch && state.appending === 0);
        texts = [...new Set([...open.map((browser) => browser.text.toString()), ...states.map(([, state]) => state.text as string)])];
        seen = [
          ...this.people.map((browser, who) =>
            browser && !browser.stopped ? `person ${who} at ${browser.server?.name} (${browser.epoch}, ${browser.confirmed})` : '',
          ),
          ...states.map(([server, state]) => `${server.name} (${state.epoch})`),
        ].join(', ');
        return settled && texts.length <= 1;
      },
      PATIENCE_MS,
    ).catch((err: unknown) => {
      if (err instanceof Violation && err.kind === 'diverged') throw new Violation('diverged', `${where}: ${seen}: ${texts.map(quote).join(' | ')}`);
      throw err;
    });
    return texts[0] ?? null;
  }

  private async closeAll(where: string): Promise<void> {
    this.hear();
    for (let who = 0; who < PEOPLE; who += 1) this.leave(who);
    await this.until(`every document is released and stored (${where})`, 'not-released', async () =>
      [...(await this.states()).values()].every((state) => state.liveDocuments === 0 && !state.storing && state.appending === 0),
    );
    const before = await this.states();
    await this.until(
      'the last checkpoint lands or is given up',
      'checkpoint-endless',
      async () => {
        const states = await this.states();
        for (const [server, state] of states) {
          if (!state.checkpointOpen || gaveUp(state)) continue;
          const attempts = state.checkpoints - (before.get(server)?.checkpoints ?? 0);
          if (attempts >= ENDLESS_ATTEMPTS) {
            this.report(new Violation('checkpoint-endless', `${server.name} still tries to store the page after ${attempts} attempts with nobody on it`));
            return true;
          }
          return false;
        }
        return true;
      },
      60_000,
    );
    // Around an outage a subscription may outlive its document. Nothing receives on it, so nothing is mixed up.
    if (this.servers[0].hasRedis && !this.redisWasCut) {
      await this.until('no server listens for the page', 'not-released', async () => (await listenersOf(this.context.redisUrl, this.pageId)).length === 0);
    }
  }

  private async settle(): Promise<void> {
    await this.turn;
    if (this.schedule.start.redis) for (const server of this.servers) server.restoreRedis();
    for (const server of this.servers) await server.heal();
    if (this.trashed) await this.restore(0);
    const generation = (): Generation => this.generation(this.epoch);

    this.note('settle: everyone who is still there');
    const shared = await this.converged('after the last step');
    this.lookAtScreens();
    const behind = new Set<string>();
    if (shared !== null) {
      // While Redis was away another server may have stored an edit and let its document go. Nobody tells the others when
      // Redis returns: their screens miss it until the next save or load. It is in the checkpoint, so nothing is lost.
      const stored = new Set(this.redisWasCut ? wordsOf((await this.storedPage()).base) : wordsOf(shared));
      for (const id of generation().words.keys()) if (stored.has(id) !== wordsOf(shared).includes(id)) behind.add(id);
      this.check(() => generation().checkComplete(shared, 'the text everyone has', this.redisWasCut ? (id) => behind.has(id) : undefined));
      if (this.redisWasCut && behind.size > 0) this.note(`  the screens are behind the checkpoint: ${[...behind]}`);
    }

    const undecided = new Set([...generation().words.keys()].filter((id) => generation().isOpen(id)));
    this.note('settle: everyone leaves, an hour passes, someone opens the page');
    await this.closeAll('after the last step');
    await this.hour();
    const reader = await this.opened(0, this.schedule.seed, 'after everyone had left');
    const reopened = await this.converged('opened again');
    if (reopened !== null) {
      this.check(() => generation().checkComplete(reopened, 'the page opened again'));
      const decided = (text: string): string => JSON.stringify(wordsOf(text).filter((id) => !undecided.has(id)));
      if (shared !== null && shared !== '' && decided(shared) !== decided(reopened) && behind.size === 0) {
        this.report(new Violation('diverged', `the page opened again shows ${quote(reopened)}, and before everyone left ${quote(shared)}`));
      }
    }
    if (!reader) return;

    this.note('settle: everyone types and saves, one after the other');
    for (let round = 0; round < 2; round += 1) {
      for (let at = 0; at < this.servers.length; at += 1) {
        const editor = round === 0 ? await this.opened(at, at, 'to edit') : this.people[at];
        if (!editor || editor.stopped) continue;
        const word = 9000 + round * 10 + at;
        this.type(editor, word, 1, 1, 1, false);
        if (!(await this.synced(editor))) this.report(new Violation('cannot-open', `an editor at ${editor.server?.name} was cut off: ${editor.closes}`));
        await this.save(editor, null);
      }
    }
    const last = await this.converged('after the saves');
    if (last !== null) this.check(() => generation().checkComplete(last, 'after the saves'));

    this.note('settle: everyone leaves');
    await this.closeAll('at the end');
    const stored = await this.storedPage();
    if (last !== null && stored.base !== last) {
      this.report(new Violation('diverged', `the stored checkpoint has ${quote(stored.base)}, and the last text was ${quote(last)}`));
    }
    // A process that dies, or loses the database's answer, between the Revision and the pointer cannot take the Revision back.
    const interrupted = this.schedule.steps.some((step) => step.op === 'kill' || step.op === 'term' || step.op === 'fail');
    const known = new Set([...this.generations.values()].flatMap((one) => [...one.revisions]));
    const stray = interrupted || this.unheard ? [] : await this.context.store.strayRevisions(this.pageId, known);
    const left = await Promise.all(stray.map((id) => this.context.store.revision(id)));
    const unexplained = left.filter((one) => one && !this.refusedBodies.has(one.sent ?? one.body)).map((one) => quote(one?.body ?? ''));
    if (unexplained.length > 0) {
      const found = unexplained.join(' | ');
      this.report(new Violation('extra-history', `${unexplained.length} Revisions that no save was answered with are in the history: ${found}`));
    }
    const stale = (await this.context.store.journalRows(this.pageId)).filter((row) => row.epoch !== this.epoch);
    if (stale.length > 0)
      this.report(new Violation('stale-journal', `${stale.length} rows of generations ${[...new Set(stale.map((row) => row.epoch))]}, now ${this.epoch}`));
  }

  private async opened(who: number, on: number, where: string): Promise<Browser | null> {
    for (let attempt = 0; ; attempt += 1) {
      const browser = await this.loadPage(who, on, false);
      if (browser?.synced) return browser;
      // The old generation's document may still be on its way out.
      if (attempt >= 20) {
        this.report(new Violation('cannot-open', `${this.server(on).name} did not open the page ${where}: ${browser?.closes}`));
        return null;
      }
      await sleep(100);
    }
  }

  async run(): Promise<RunResult> {
    const { start } = this.schedule;
    let violation: RunResult['violation'] = null;
    try {
      const filler = (i: number): number => (start.crlf ? 1 : i);
      const body = Array.from({ length: start.words }, (_, i) => wordText(`b${i}`, filler(i))).join(start.crlf ? '\r\n' : '');
      const ahead = start.checkpoint === 'ahead' ? [wordText('c0', 2), wordText('c1', 1)] : [];
      const journal = Array.from({ length: start.journal }, (_, i) => `j${i}`);
      this.pageId = await this.context.store.makePage(this.context.userId, {
        body,
        checkpoint: start.checkpoint !== 'none' && (body !== '' || ahead.length > 0),
        ahead,
        journal: journal.map((id) => wordText(id, 1)),
      });
      const first = await this.storedPage();
      const generation = this.generation(0);
      for (const id of journal) generation.startedInJournal(id);
      generation.startWith(first.base, first.revisionId);
      this.servers = await this.context.fleet.take(start.replicas, start.redis);
      for (const server of this.servers) this.use(server);
      this.note(`start ${JSON.stringify(start)} at ${this.servers.map((server) => server.name).join(', ')}: ${quote(first.base)}`);
      await this.countDrops();
      if (this.schedule.mode === 'serial') await this.runSerial();
      else await this.runConcurrent();
      await this.settle();
    } catch (err) {
      violation =
        err instanceof Violation
          ? { kind: err.kind, detail: err.detail }
          : { kind: 'error', detail: err instanceof Error ? (err.stack ?? err.message) : String(err) };
      this.note(`FAILED ${violation.kind}: ${violation.detail}`);
      const states = await this.states().catch(() => new Map<Server, FuzzPageState>());
      this.describeEnd(states);
      // An api that loses its database mid-write answers with errors, and the run is no evidence of anything.
      const dropped = [...states].filter(([server, state]) => state.databaseDrops > (this.dropsBefore.get(server) ?? 0)).map(([server]) => server.name);
      if (dropped.length > 0)
        violation = { kind: 'error', detail: `MongoDB closed connections of ${dropped.join(', ')} during this run: ${violation.kind}: ${violation.detail}` };
    }
    const stderr = Object.fromEntries([...this.used].map((server) => [server.name, server.harness.stderr().slice(this.printed.get(server))]));
    await this.cleanUp();
    return { violation, log: this.log, stderr, ms: Date.now() - this.started, pageId: this.pageId };
  }

  private describeEnd(states: Map<Server, FuzzPageState>): void {
    for (const [server, state] of states) this.note(`  ${server.name}: ${JSON.stringify(state)}`);
    for (const [who, browser] of this.people.entries()) {
      if (browser) {
        this.note(
          `  person ${who} at ${browser.server?.name}, generation ${browser.epoch}, connected=${browser.connected} confirmed=${browser.confirmed} stopped=${browser.stopped} closes=${browser.closes}: ${quote(browser.text.toString())}`,
        );
      }
    }
  }

  private async cleanUp(): Promise<void> {
    for (const browser of this.people) browser?.destroy();
    for (const server of this.servers) {
      if (server.gone) continue;
      server.restoreRedis();
      await server.heal().catch(() => undefined);
    }
    for (const server of this.servers) if (!server.gone) await server.call('fuzz.forget', { pageId: this.pageId }).catch(() => undefined);
    if (this.pageId) await this.context.store.forget(this.pageId).catch(() => undefined);
  }
}

/**
 * A checkpoint that did not land is tried again, each time after twice the wait before. One that is not tried again well
 * after that has been given up, which the engine does when it can never land.
 */
function gaveUp(state: FuzzPageState): boolean {
  return (state.checkpointAge ?? Number.POSITIVE_INFINITY) > 1000 + Math.min(60_000, RETRY_MS * 2 ** state.checkpointsInVain);
}

const runSchedule = (schedule: Schedule, context: RunContext): Promise<RunResult> => new Run(schedule, context).run();

/** Runs it a second time when something broke that says nothing about the servers, such as the connection to the database. */
export async function runScheduleSoundly(schedule: Schedule, context: RunContext): Promise<RunResult> {
  const result = await runSchedule(schedule, context);
  return result.violation?.kind === 'error' ? runSchedule(schedule, context) : result;
}

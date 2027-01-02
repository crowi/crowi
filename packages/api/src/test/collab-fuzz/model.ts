/**
 * What a page has to contain, kept apart from the servers under test.
 *
 * Everything typed is a numbered word, `{12.0}` and some filler, so that a text tells by itself what is missing, doubled
 * or out of order. A page has generations (`collabLifecycleVersion`): a body written from outside, a move and the trash
 * start a new one, and nothing of an older one may come into it except what that write put there.
 *
 * What may be lost, and nothing else:
 *   - a word the server never confirmed to the browser that typed it;
 *   - a confirmed word that a SIGKILL caught before any journal row, checkpoint or Revision had it;
 *   - a word that after a SIGKILL was only in the journal, if an hour passes before anyone opens the page again;
 *   - a word of an older generation, unless the write that ended it carried it over;
 *   - the deletions, if a page was emptied and left without saving: an empty text is never stored over a body.
 */

const WORD = /\{([a-z]?\d+(?:\.\d+)?)\}/g;

const FILLERS = ['', ' ', ' lorem ', '\n', ' 日本語の文 ', ' 👩‍💻é\n\n- '];

export const wordText = (id: string, filler: number): string => `{${id}}${FILLERS[filler % FILLERS.length]}`;

export const wordsOf = (text: string): string[] => [...text.matchAll(WORD)].map((match) => match[1]);

/** The places a whole line can be inserted at. */
export const lineStartsOf = (text: string): number[] => [0, ...[...text.matchAll(/\n/g)].map((match) => match.index + 1).filter((at) => at < text.length)];

/**
 * The words that can be taken out of a text by one edit only. Of two words side by side, a diff may as well take the end
 * of the one and the start of the other, and what someone types between them at that moment would end up inside a word.
 */
export const removableFrom = (text: string): Array<{ id: string; from: number; to: number }> =>
  [...text.matchAll(WORD)]
    .map((match) => ({ id: match[1], from: match.index, to: match.index + match[0].length }))
    .filter(({ from, to }) => text[from - 1] !== '}' && text[to] !== '{');

/** The places a word can be inserted at without splitting another. */
export const gapsOf = (text: string): number[] => {
  const gaps = [...text.matchAll(WORD)].map((match) => match.index);
  if (gaps[0] !== 0) gaps.unshift(0);
  if (text.length > 0) gaps.push(text.length);
  return gaps;
};

export type ViolationKind =
  | 'duplicate'
  | 'foreign'
  | 'garbled'
  | 'order'
  | 'lost'
  | 'undeleted'
  | 'diverged'
  | 'save-refused'
  | 'save-unanswered'
  | 'save-content'
  | 'cannot-open'
  | 'stale-journal'
  | 'empty-checkpoint'
  | 'extra-history'
  | 'not-released'
  | 'checkpoint-endless'
  | 'write-failed'
  | 'crashed';

export class Violation extends Error {
  constructor(
    readonly kind: ViolationKind,
    readonly detail: string,
  ) {
    super(`${kind}: ${detail}`);
    this.name = 'Violation';
  }
}

interface Word {
  /** `received` by a server, as far as its browser was told; `unsure` once a server died with it or its browser left. */
  inserted: 'pending' | 'received' | 'unsure';
  deleted: 'no' | 'pending' | 'received' | 'unsure';
  /** A SIGKILL left it, or its deletion, to the journal alone, and no server has loaded it since. */
  journalOnly: boolean;
  /** Known to be in the journal or a checkpoint, so that no SIGKILL can take it. */
  kept: boolean;
  deletionKept: boolean;
  /** The journal refused an append before this was found stored: it may be in no row. */
  atRisk: boolean;
  deletionAtRisk: boolean;
  /** Deleted together with all the rest, which a server may undo until a text is stored again. */
  mayReturn: boolean;
  /** `deleted` is `unsure` for that reason only. */
  excused: boolean;
}

const newWord = (inserted: Word['inserted'], journalOnly = false): Word => ({
  inserted,
  deleted: 'no',
  journalOnly,
  kept: false,
  deletionKept: false,
  atRisk: false,
  deletionAtRisk: false,
  mayReturn: false,
  excused: false,
});

export class Generation {
  readonly words = new Map<string, Word>();
  /** Revisions made in this generation, the one it started from included. */
  readonly revisions = new Set<string>();
  /** False until the write that started the generation has been read back: nothing in it can be called foreign yet. */
  known = false;

  constructor(readonly epoch: number) {}

  startWith(text: string, revisionId: string | null): void {
    for (const id of wordsOf(text)) {
      if (!this.words.has(id)) this.words.set(id, newWord('received'));
    }
    if (revisionId) this.revisions.add(revisionId);
    this.known = true;
  }

  typed(id: string): void {
    this.words.set(id, newWord('pending'));
  }

  startedInJournal(id: string): void {
    this.words.set(id, newWord('received', true));
  }

  deleted(id: string): void {
    const word = this.words.get(id);
    if (word && word.deleted !== 'received') word.deleted = 'pending';
  }

  /** The server confirmed everything `ids` and `deletions` stand for. */
  confirmed(ids: Iterable<string>, deletions: Iterable<string>): void {
    for (const id of ids) {
      const word = this.words.get(id);
      if (word) word.inserted = 'received';
    }
    for (const id of deletions) {
      const word = this.words.get(id);
      if (!word) continue;
      word.deleted = word.mayReturn ? 'unsure' : 'received';
      word.excused = word.mayReturn;
    }
  }

  /** A write was turned down as a whole: what it would have added is nowhere, and what it would have deleted stays. */
  refused(added: Iterable<string>, deletions: Iterable<string>): void {
    for (const id of added) this.words.delete(id);
    for (const id of deletions) {
      const word = this.words.get(id);
      if (word?.deleted === 'pending') word.deleted = 'no';
    }
  }

  /** The page was left without any text: until one is stored again (`refilled`), a server may go back to the saved body. */
  emptied(): void {
    for (const word of this.words.values()) {
      if (word.deleted === 'no') continue;
      word.mayReturn = true;
      if (word.deleted !== 'received') continue;
      word.deleted = 'unsure';
      word.excused = true;
    }
  }

  /** This text is stored, by a save or a checkpoint: what was deleted before and is not in it has no way back. */
  refilled(text: string): void {
    const ids = new Set(wordsOf(text));
    if (ids.size === 0) return;
    for (const [id, word] of this.words) {
      if (!word.mayReturn || ids.has(id)) continue;
      word.mayReturn = false;
      if (word.excused && word.deleted === 'unsure') word.deleted = 'received';
      word.excused = false;
    }
  }

  /** A browser that left took back nothing: what it had not heard of may or may not have arrived. */
  abandoned(ids: Iterable<string>, deletions: Iterable<string>): void {
    for (const id of ids) {
      const word = this.words.get(id);
      if (word?.inserted === 'pending') word.inserted = 'unsure';
    }
    for (const id of deletions) {
      const word = this.words.get(id);
      if (word?.deleted === 'pending') word.deleted = 'unsure';
    }
  }

  /**
   * A server's document has this text. Its words did arrive, and what a SIGKILL had left to the journal is that server's
   * to store from now on.
   */
  seen(text: string): void {
    const ids = new Set(wordsOf(text));
    for (const [id, word] of this.words) {
      if (ids.has(id)) word.inserted = 'received';
      if (ids.has(id) || word.deleted === 'received') word.journalOnly = false;
    }
  }

  /**
   * No server has a journal append on its way, so what `words` and `deletions` had confirmed is in the database, unless
   * the journal `refused` an append since the last look. `stored` says which words are there.
   */
  settled(words: Iterable<string>, deletions: Iterable<string>, refused: boolean, stored: (id: string) => boolean): void {
    for (const [id, word] of this.words) {
      if (stored(id)) word.atRisk = false;
      else if (refused && !word.kept) word.atRisk = true;
      if (!stored(id)) word.deletionAtRisk = false;
      else if (refused && !word.deletionKept) word.deletionAtRisk = true;
    }
    for (const id of words) {
      const word = this.words.get(id);
      if (word && !word.atRisk) word.kept = true;
    }
    for (const id of deletions) {
      const word = this.words.get(id);
      if (word && !word.deletionAtRisk) word.deletionKept = true;
    }
  }

  /** A server was killed. `stored` says whether the database has a word, `checkpointed` whether it has it for good. */
  killed(stored: (id: string) => boolean, checkpointed: (id: string) => boolean): void {
    const gone: string[] = [];
    for (const [id, word] of this.words) {
      if (word.inserted === 'received') {
        if (stored(id)) {
          if (!checkpointed(id)) word.journalOnly = true;
        } else if (!word.kept) word.inserted = 'unsure';
        else if (word.deleted === 'no') gone.push(`{${id}}`);
      }
      if (word.deleted === 'received' && !word.deletionKept) word.deleted = 'unsure';
      // The deletion is in the same journal.
      if (word.deleted === 'received' && checkpointed(id)) word.journalOnly = true;
    }
    if (gone.length > 0) throw new Violation('lost', `${gone.join(' ')} had been journalled, and the database does not have it after a SIGKILL`);
  }

  /**
   * The journal is gone. `live` says whether an open document has a word, `checkpointed` whether the page has it: what
   * is in neither is nowhere any more, whatever happens to the page later.
   */
  journalExpired(live: (id: string) => boolean, checkpointed: (id: string) => boolean, emptied: boolean): void {
    const gone: string[] = [];
    for (const [id, word] of this.words) {
      if (word.deleted === 'received' && checkpointed(id) && (emptied || word.journalOnly)) word.deleted = 'unsure';
      // Without its rows, only an open document has it, and a SIGKILL takes that along.
      if (checkpointed(id)) word.deletionKept = false;
      else word.kept = false;
      if (word.inserted !== 'received' || word.deleted !== 'no' || live(id) || checkpointed(id)) continue;
      if (word.journalOnly) word.inserted = 'unsure';
      else gone.push(`{${id}}`);
    }
    if (gone.length > 0) throw new Violation('lost', `${gone.join(' ')} neither stored nor in an open document once the journal expired`);
  }

  /** Typed or deleted, and nobody knows whether a server heard of it: it may still turn up. */
  isOpen(id: string): boolean {
    const word = this.words.get(id);
    return word !== undefined && (word.inserted !== 'received' || word.deleted === 'pending' || word.deleted === 'unsure');
  }

  isDeleted(id: string): boolean {
    return (this.words.get(id)?.deleted ?? 'no') !== 'no';
  }

  /** Wrong in any text of this generation, at any moment. */
  checkShape(text: string, where: string): void {
    const ids = wordsOf(text);
    const rest = text.replace(WORD, '');
    if (/[{}]/.test(rest)) throw new Violation('garbled', `${where}: part of a word in ${quote(text)}`);
    const seen = new Set<string>();
    const lastOfRun = new Map<string, number>();
    for (const id of ids) {
      if (seen.has(id)) throw new Violation('duplicate', `${where}: {${id}} stands twice in ${quote(text)}`);
      seen.add(id);
      if (this.known && !this.words.has(id)) {
        throw new Violation('foreign', `${where}: {${id}} does not belong to generation ${this.epoch}: ${quote(text)}`);
      }
      const [run, index] = id.split('.');
      if (index === undefined) continue;
      if (Number(index) < (lastOfRun.get(run) ?? -1)) throw new Violation('order', `${where}: {${id}} comes after a later word of its run in ${quote(text)}`);
      lastOfRun.set(run, Number(index));
    }
  }

  /** Wrong in the text everyone has once nothing is on its way any more. */
  checkComplete(text: string, where: string, except: (id: string) => boolean = () => false): void {
    this.checkShape(text, where);
    const ids = new Set(wordsOf(text));
    const lost = [...this.words]
      .filter(([id, word]) => word.inserted === 'received' && word.deleted === 'no' && !ids.has(id) && !except(id))
      .map(([id]) => `{${id}}`);
    if (lost.length > 0) throw new Violation('lost', `${where}: ${lost.join(' ')} not in ${quote(text)}`);
    const back = [...this.words].filter(([id, word]) => word.deleted === 'received' && ids.has(id) && !except(id)).map(([id]) => `{${id}}`);
    if (back.length > 0) throw new Violation('undeleted', `${where}: ${back.join(' ')} deleted, and still in ${quote(text)}`);
  }
}

export const quote = (text: string): string => {
  const flat = JSON.stringify(text);
  return flat.length > 600 ? `${flat.slice(0, 400)} … ${flat.slice(-190)}` : flat;
};

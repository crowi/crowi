/**
 * The operation sequences of the randomized collaboration test: what one is, how a seed makes one, and how a failing one
 * is made shorter. Nothing here talks to a server.
 */

export type Mode = 'serial' | 'concurrent';

/** Where a page starts. `checkpoint` and `journal` are edits nobody saved, as an earlier session leaves them. */
export interface Start {
  /** How many api processes serve the page. */
  replicas: number;
  /** One process without Redis, as a single server may run. */
  redis: boolean;
  /** Numbered words in the saved body; 0 is an empty page. */
  words: number;
  crlf: boolean;
  checkpoint: 'none' | 'body' | 'ahead';
  /** Numbered words that are only in the journal. */
  journal: number;
}

/** A person is an index, a replica is taken modulo the number of replicas, and a place in the text is a fraction. */
export type Op =
  | { op: 'open'; who: number; on: number; readonly?: boolean }
  | { op: 'type'; who: number; at: number; count: number; filler: number; offline?: boolean }
  | { op: 'paste'; who: number; at: number; count: number; filler: number }
  | { op: 'delete'; who: number; at: number; count: number }
  | { op: 'clear'; who: number }
  | { op: 'save'; who: number; typing?: boolean }
  | { op: 'close'; who: number }
  | { op: 'leaveAll' }
  /** Types and closes without waiting for the server. */
  | { op: 'typeClose'; who: number; at: number; acked: boolean }
  /** The network drops and comes back, to the same browser document, maybe through another replica. */
  | { op: 'reconnect'; who: number; on: number }
  /** A body written from outside the editor: a new one, or the saved one with a word added. */
  | { op: 'write'; on: number; append: boolean }
  /**
   * An AI or another tool changes a part of the saved body: one line more, or one word less. While the page is open there,
   * the change goes into the document being edited. With `recall` it starts from what it sent last, not from the body.
   */
  | { op: 'edit'; on: number; at: number; remove?: true; recall?: true }
  | { op: 'revert'; on: number; back: number }
  | { op: 'move'; on: number }
  | { op: 'trash'; on: number }
  | { op: 'restore'; on: number }
  | { op: 'redisCut'; on: number }
  | { op: 'redisBack'; on: number }
  | { op: 'term'; on: number; comeBack: number }
  | { op: 'kill'; on: number; comeBack: number }
  | { op: 'slow'; on: number; point: string; ms: number }
  | { op: 'fail'; on: number; point: string; times: number }
  | { op: 'heal'; on: number }
  /** An hour passes: every store that was due has run, documents nobody has open are released, and the journal's TTL has removed its rows. */
  | { op: 'hour' }
  | { op: 'wait'; ms: number };

export type OpName = Op['op'];

/**
 * An op as it runs: its number (which names the words it types) and, in a concurrent run, the pause before the next and
 * whether it waits for the one before to be over.
 */
export type Step = Op & { n: number; gap: number; after?: true };

export interface Schedule {
  seed: number;
  mode: Mode;
  start: Start;
  steps: Step[];
}

export const PEOPLE = 4;

/** mulberry32. */
export function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Delays stay well under the engine's 4.5 s shutdown limit, past which it may leave edits to the journal. */
const SLOW_POINTS = [
  'persistence.appendJournal',
  'persistence.beginCheckpoint',
  'persistence.commitCheckpoint',
  'persistence.commitCheckpoint:after',
  'persistence.readPage',
  'persistence.readJournal',
  'persistence.prepareRevision',
  'persistence.commitPointer',
  'persistence.pruneJournal',
  'authorization.readCollabAdmissionFacts',
];

const STORE_POINTS = ['persistence.beginCheckpoint', 'persistence.commitCheckpoint', 'persistence.commitCheckpoint:after'];

/** `:after` loses the answer of a call that took effect. */
const FAIL_POINTS = [
  'persistence.appendJournal',
  'persistence.appendJournal:after',
  'persistence.beginCheckpoint',
  'persistence.commitCheckpoint',
  'persistence.commitCheckpoint:after',
  'persistence.readPage',
  'persistence.readJournal',
  'persistence.prepareRevision',
  'persistence.commitPointer',
  'persistence.commitPointer:after',
  'persistence.pruneJournal',
];

/** How often a step starts one of the `scenes` below instead of being drawn on its own. */
const SCENE_SHARE = 0.2;

/** How often an `edit` follows a step. */
const EDIT_SHARE = 0.15;

type DrawnOpName = Exclude<OpName, 'edit'>;

const WEIGHTS: Readonly<Record<DrawnOpName, number>> = {
  open: 6,
  type: 24,
  paste: 4,
  delete: 7,
  clear: 1.5,
  save: 12,
  close: 6,
  leaveAll: 1.5,
  typeClose: 5,
  reconnect: 5,
  write: 4,
  revert: 2,
  move: 2.5,
  trash: 1.2,
  restore: 1.5,
  redisCut: 2.5,
  redisBack: 3,
  term: 1.5,
  kill: 1.5,
  slow: 5,
  fail: 4,
  heal: 2,
  hour: 3,
  wait: 7,
};

export interface GenerateOptions {
  mode: Mode;
  steps: readonly [number, number];
  maxReplicas: number;
  /** Ops left out altogether. */
  without?: ReadonlySet<OpName>;
  /** At most this many `term` and `kill` together: each one costs a process start. */
  maxRestarts?: number;
  /** Fixes the number of replicas, to spread a short list of seeds over the shapes. */
  replicas?: number;
}

export function generate(seed: number, options: GenerateOptions): Schedule {
  const random = randomOf(seed);
  const int = (below: number): number => Math.floor(random() * below);
  const chance = (p: number): boolean => random() < p;
  const pick = <T>(list: readonly T[]): T => list[int(list.length)];

  // Drawn even when `replicas` decides, so that fixing it does not change the rest of the sequence.
  const shape = random();
  const drawn = shape < 0.25 ? 1 : shape < 0.72 ? 2 : 3;
  const replicas = Math.min(options.replicas ?? drawn, options.maxReplicas);
  const alone = chance(0.5);
  const words = chance(0.88) ? 2 + int(5) : 0;
  const checkpoint = pick(['none', 'none', 'body', 'ahead'] as const);
  const start: Start = {
    replicas,
    redis: replicas > 1 || alone,
    words,
    crlf: chance(0.1),
    checkpoint,
    // Without a checkpoint, edits kept in the journal only fit the document a server seeds from a body. An empty body seeds nothing.
    journal: (checkpoint !== 'none' || words === 0) && chance(0.35) ? 1 + int(3) : 0,
  };

  const on = (): number => int(replicas);
  const who = (): number => int(PEOPLE);
  const make: Record<DrawnOpName, () => Op> = {
    open: () => ({ op: 'open', who: who(), on: on(), ...(chance(0.15) ? { readonly: true } : {}) }),
    type: () => ({ op: 'type', who: who(), at: random(), count: 1 + int(4), filler: int(6), ...(chance(0.12) ? { offline: true } : {}) }),
    paste: () => ({ op: 'paste', who: who(), at: random(), count: 2 + int(12), filler: int(6) }),
    delete: () => ({ op: 'delete', who: who(), at: random(), count: 1 + int(3) }),
    clear: () => ({ op: 'clear', who: who() }),
    save: () => ({ op: 'save', who: who(), ...(chance(0.3) ? { typing: true } : {}) }),
    close: () => ({ op: 'close', who: who() }),
    leaveAll: () => ({ op: 'leaveAll' }),
    typeClose: () => ({ op: 'typeClose', who: who(), at: random(), acked: chance(0.6) }),
    reconnect: () => ({ op: 'reconnect', who: who(), on: on() }),
    write: () => ({ op: 'write', on: on(), append: chance(0.5) }),
    revert: () => ({ op: 'revert', on: on(), back: 1 + int(3) }),
    move: () => ({ op: 'move', on: on() }),
    trash: () => ({ op: 'trash', on: on() }),
    restore: () => ({ op: 'restore', on: on() }),
    redisCut: () => ({ op: 'redisCut', on: on() }),
    redisBack: () => ({ op: 'redisBack', on: on() }),
    term: () => ({ op: 'term', on: on(), comeBack: on() }),
    kill: () => ({ op: 'kill', on: on(), comeBack: on() }),
    slow: () => ({ op: 'slow', on: on(), point: pick(SLOW_POINTS), ms: 50 + int(8) * 100 }),
    fail: () => ({ op: 'fail', on: on(), point: pick(FAIL_POINTS), times: 1 + int(3) }),
    heal: () => ({ op: 'heal', on: on() }),
    hour: () => ({ op: 'hour' }),
    wait: () => ({ op: 'wait', ms: chance(0.6) ? 10 + int(120) : 300 + int(500) }),
  };
  // What people and servers do in a row, and what steps drawn one by one seldom line up: an edit that a server has not
  // stored yet when something else happens, and nobody who types again afterwards and so has it stored after all.
  const typing = (person: number): Op => ({ op: 'type', who: person, at: random(), count: 1 + int(2), filler: int(6) });
  const slowStore = (server: number): Op[] => (chance(0.8) ? [{ op: 'slow', on: server, point: pick(STORE_POINTS), ms: 300 + int(8) * 150 }] : []);
  const ending = (server: number): Op => ({ op: chance(0.5) ? 'term' : 'kill', on: server, comeBack: on() });
  const two = (): [number, number] => {
    const first = on();
    return [first, chance(0.8) ? (first + 1) % replicas : on()];
  };
  const scenes: Array<() => Op[]> = [
    () => {
      const server = on();
      const end = ending(server);
      // Whoever is still there after a restart brings the edit back from the browser. A server that is told to stop has
      // to store it without them, and the one after a SIGKILL has to store what it finds in the journal.
      const empty = chance(end.op === 'term' ? 0.75 : 0.25);
      return [
        { op: 'open', who: 0, on: server },
        ...slowStore(server),
        typing(0),
        ...(chance(0.7) ? [{ op: 'wait', ms: 10 + int(60) } as const] : []),
        ...(empty ? [{ op: 'leaveAll' } as const] : []),
        end,
        { op: 'hour' },
        { op: 'leaveAll' },
        { op: 'hour' },
      ];
    },
    // The server an edit was typed on dies before it stored it, and the other one has it from Redis only.
    () => {
      const [first, second] = two();
      return [
        { op: 'open', who: 0, on: first },
        { op: 'open', who: 1, on: second },
        ...slowStore(first),
        typing(0),
        { op: 'wait', ms: 20 + int(60) },
        { op: 'kill', on: first, comeBack: second },
        ...(chance(0.5) ? [{ op: 'hour' } as const] : []),
        { op: 'leaveAll' },
        { op: 'hour' },
      ];
    },
    // Everything is deleted, and nobody saves that.
    () => [{ op: 'open', who: 0, on: on() }, { op: 'clear', who: 0 }, ...(chance(0.5) ? [{ op: 'leaveAll' } as const] : []), { op: 'hour' }],
    () => {
      const [first, second] = two();
      return [
        { op: 'open', who: 0, on: first },
        { op: 'open', who: 1, on: second },
        ...slowStore(first),
        typing(0),
        { op: 'wait', ms: 120 + int(200) },
        { op: 'typeClose', who: 1, at: random(), acked: true },
        ...(chance(0.7) ? [{ op: 'close', who: 0 } as const] : []),
        { op: 'hour' },
      ];
    },
    () => {
      const [first, second] = two();
      const apart = start.redis && chance(0.5);
      const save = (person: number): Op[] => [typing(person), { op: 'save', who: person }];
      return [
        { op: 'open', who: 0, on: first },
        { op: 'open', who: 1, on: second },
        ...(apart ? [{ op: 'redisCut', on: first } as const] : []),
        ...save(0),
        ...save(1),
        ...save(0),
        ...(apart ? [{ op: 'redisBack', on: first } as const] : []),
      ];
    },
    () => {
      const server = on();
      const visit = (person: number): Op[] => [
        { op: 'open', who: person, on: server },
        { op: 'close', who: person },
      ];
      const change: Op = chance(0.5) ? { op: 'write', on: on(), append: true } : { op: 'move', on: on() };
      return [...(chance(0.5) ? [{ op: 'leaveAll' } as const] : []), ...visit(0), change, ...visit(1)];
    },
  ];
  const names = (Object.keys(WEIGHTS) as DrawnOpName[]).filter((name) => !options.without?.has(name) && (start.redis || !name.startsWith('redis')));
  const total = names.reduce((sum, name) => sum + WEIGHTS[name], 0);
  const draw = (): DrawnOpName => {
    let left = random() * total;
    for (const name of names) {
      left -= WEIGHTS[name];
      if (left < 0) return name;
    }
    return names[names.length - 1];
  };

  const steps: Step[] = [];
  const length = options.steps[0] + int(options.steps[1] - options.steps[0] + 1);
  let restarts = 0;
  while (steps.length < length) {
    const scene = chance(SCENE_SHARE);
    const after = options.mode === 'concurrent' && scene && chance(0.75);
    for (const op of scene ? pick(scenes)() : [make[draw()]()]) {
      const gap = options.mode === 'concurrent' ? (chance(0.5) ? 0 : int(90)) : 0;
      if (options.without?.has(op.op)) continue;
      if (op.op === 'term' || op.op === 'kill') {
        if (restarts >= (options.maxRestarts ?? Number.POSITIVE_INFINITY)) continue;
        restarts += 1;
      }
      steps.push({ ...op, n: steps.length + 1, gap, ...(after ? { after } : {}) });
    }
  }
  return { seed, mode: options.mode, start, steps: options.without?.has('edit') ? steps : withEdits(seed, options, replicas, steps) };
}

/** Puts edits between the steps, from a random sequence of their own: without them a seed makes the same other steps. */
function withEdits(seed: number, { mode, without }: GenerateOptions, replicas: number, steps: readonly Step[]): Step[] {
  const random = randomOf(seed ^ 0x5bd1e995);
  const edit = (on: number): Op => ({
    op: 'edit',
    on,
    at: random(),
    ...(random() < 0.3 ? { remove: true } : {}),
    ...(random() < 0.5 ? { recall: true } : {}),
  });
  // A tool that goes on writing while someone types: the typing is merged into its second edit, and its third one may
  // start from what it sent, which lacks it.
  const beside = (on: number, who: number): Op[] => [
    { op: 'open', who, on },
    edit(on),
    { op: 'type', who, at: random(), count: 1 + Math.floor(random() * 2), filler: Math.floor(random() * 6) },
    edit(on),
    ...(random() < 0.5 ? [{ op: 'save', who } as const] : []),
    edit(on),
  ];
  const all: Step[] = [];
  let n = steps.length;
  for (const step of steps) {
    all.push(step);
    if (random() >= EDIT_SHARE) continue;
    const on = Math.floor(random() * replicas);
    for (const op of random() < 0.4 ? beside(on, Math.floor(random() * PEOPLE)) : [edit(on)]) {
      if (without?.has(op.op)) continue;
      n += 1;
      all.push({ ...op, n, gap: mode === 'concurrent' && random() < 0.5 ? Math.floor(random() * 90) : 0 });
    }
  }
  return all;
}

/**
 * Leaves out steps, and then simplifies the start, for as long as `fails` still says yes. Steps keep their numbers, so
 * the words in a shortened run are the words of the original one. `fails` decides how often to try a candidate: a
 * failure that depends on timing does not happen on every run.
 */
export async function shorten(schedule: Schedule, fails: (candidate: Schedule) => Promise<boolean>, expired: () => boolean = () => false): Promise<Schedule> {
  let best = schedule;
  for (let size = Math.ceil(best.steps.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let again = true; again; ) {
      again = false;
      for (let from = best.steps.length - size; from > -size; from -= size) {
        if (expired()) return best;
        const steps = best.steps.filter((_step, index) => index < from || index >= from + size);
        if (steps.length === best.steps.length) continue;
        const candidate = { ...best, steps };
        if (await fails(candidate)) {
          best = candidate;
          again = size === 1;
        }
      }
    }
  }
  const simpler: Array<Partial<Start>> = [
    { journal: 0 },
    { checkpoint: 'none', journal: 0 },
    { crlf: false },
    { words: 1 },
    { replicas: best.start.replicas - 1 },
  ];
  for (const change of simpler) {
    const start = { ...best.start, ...change };
    if (expired() || start.replicas < 1 || JSON.stringify(start) === JSON.stringify(best.start)) continue;
    const candidate = { ...best, start };
    if (await fails(candidate)) best = candidate;
  }
  return best;
}

export function describeStep(step: Step): string {
  const { op, n, gap, after, ...rest } = step;
  const args = Object.entries(rest)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? Number(value.toFixed(3)) : value}`)
    .join(' ');
  return `${n}. ${op}${args ? ` ${args}` : ''}${after ? ' (after the one before)' : ''}${gap ? ` (+${gap} ms)` : ''}`;
}

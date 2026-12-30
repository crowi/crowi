/**
 * Content-free observation of one preparation, for the diagnostic file an operator can send back. Every string it keeps
 * is a fixed word, a word the source declared as a module constant (only after `allowDeclarations`), or `other`; values
 * of the source are reduced to the name of their type and never held.
 *
 * The top level holds constants, functions and types only: it and `source-http` import each other.
 */
import { isImportBundleErrorCode } from './errors';
import { UNRESOLVED_LINK_CODES } from './link-classification';
import type { ImportRecord } from './schemas';
import { NumberLiteral } from './source-http';
import { STREAM_KINDS, type StreamKind } from './source-ref';

export type ImportConvertCategory = 'block' | 'inline' | 'element' | 'macro' | 'property';
export type ImportConvertResult = 'converted' | 'substituted' | 'unsupported';
export type ImportObservedPhase = 'list' | 'people' | 'content' | 'attachments' | 'verify';
export type ImportJsonType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array' | 'missing' | 'other';
export type ImportShapeProblem = 'type' | 'enum' | 'format' | 'inconsistent';
export type ImportRequestFailureReason =
  | 'not_allowed'
  | 'status'
  | 'retry_after'
  | 'transport'
  | 'timeout'
  | 'content_type'
  | 'json'
  | 'limit'
  | 'redirect'
  | 'file_headers'
  | 'file_length'
  | 'body'
  | 'aborted';
export type ImportRetryCause = 'rate_limited' | 'server_error' | 'transport' | 'timeout';

/** The words a source plugin declares, as module constants. Anything else it reports is counted as `other`. */
export interface ImportObservationVocabulary {
  readonly requests?: readonly string[];
  readonly fields?: readonly string[];
  readonly kinds?: Readonly<Partial<Record<ImportConvertCategory, readonly string[]>>>;
  readonly diagnostics?: readonly string[];
}

export type ImportObservationEvent =
  | { type: 'phase'; phase: ImportObservedPhase }
  | { type: 'shape'; request: string; field: string; expected: ImportJsonType; problem: ImportShapeProblem; value: unknown }
  | { type: 'convert'; category: ImportConvertCategory; kind: string; result: ImportConvertResult; count?: number };

/** Never throws; the `undefined` return keeps an `async` function from being passed. */
export type ImportObserve = (event: ImportObservationEvent) => undefined;

export type ImportTrialStage = 'setup' | 'check' | 'read' | 'validate' | 'seal' | 'done';

/** One logical request of `createSourceHttp`, sent over a route that is not part of the public `observe`. */
export interface ImportRequestEvent {
  request: string;
  status: number | null;
  durationMs: number;
  retried: Partial<Record<ImportRetryCause, number>>;
  reason: ImportRequestFailureReason | null;
}

export const REQUEST_EVENT_SINK: unique symbol = Symbol.for('crowi.import.trial.request') as never;

export type ObservedRequestSink = ImportObserve & { [REQUEST_EVENT_SINK]?: (event: ImportRequestEvent) => void };

export interface ImportTrialObservations {
  stage: ImportTrialStage;
  stages: { stage: ImportTrialStage; durationMs: number }[];
  phases: { phase: ImportObservedPhase; durationMs: number }[];
  lastPhase: ImportObservedPhase | null;
  lastRequest: string | null;
  records: Record<StreamKind, number>;
  blobs: number;
  checkDiagnostics: { code: string; count: number }[];
  diagnostics: { code: string; count: number }[];
  requests: {
    request: string;
    status: number | null;
    reason: ImportRequestFailureReason | null;
    count: number;
    retries: number;
    retried: Record<ImportRetryCause, number>;
    totalMs: number;
    maxMs: number;
  }[];
  shapes: { request: string; field: string; expected: ImportJsonType; actual: ImportJsonType; problem: ImportShapeProblem; count: number }[];
  conversions: { category: ImportConvertCategory; kind: string; result: ImportConvertResult; count: number }[];
  invalidEvents: number;
  crash: { error: 'TypeError' | 'RangeError' | 'SyntaxError' | 'Error' | 'other'; frames: { package: string; line: number; column: number }[] } | null;
}

export interface ImportTrialCollector {
  allowDeclarations(): void;
  declare(vocabulary: unknown): void;
  stage(stage: ImportTrialStage): void;
  channel(): { readonly observe: ImportObserve; close(): void };
  checkDiagnostic(code: unknown): void;
  record(record: ImportRecord): void;
  blob(): void;
  crash(error: unknown): void;
  dropUnlisted(isSecret: (name: string) => boolean): void;
  snapshot(): ImportTrialObservations;
  unlisted(): readonly { category: ImportConvertCategory; kind: string }[];
}

const CATEGORIES: readonly ImportConvertCategory[] = ['block', 'inline', 'element', 'macro', 'property'];
const RESULTS: readonly ImportConvertResult[] = ['converted', 'substituted', 'unsupported'];
const PHASES: readonly ImportObservedPhase[] = ['list', 'people', 'content', 'attachments', 'verify'];
const JSON_TYPES: readonly ImportJsonType[] = ['string', 'number', 'boolean', 'null', 'object', 'array', 'missing', 'other'];
const PROBLEMS: readonly ImportShapeProblem[] = ['type', 'enum', 'format', 'inconsistent'];
const REASONS: readonly ImportRequestFailureReason[] = [
  'not_allowed',
  'status',
  'retry_after',
  'transport',
  'timeout',
  'content_type',
  'json',
  'limit',
  'redirect',
  'file_headers',
  'file_length',
  'body',
  'aborted',
];
const RETRY_CAUSES: readonly ImportRetryCause[] = ['rate_limited', 'server_error', 'transport', 'timeout'];
const CRASH_ERRORS = ['TypeError', 'RangeError', 'SyntaxError', 'Error'] as const;

const WORD = /^[A-Za-z][A-Za-z0-9_.:[\]-]{0,63}$/;
const DIAGNOSTIC_CODE = /^import\.[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const MAX_DIAGNOSTIC_CODE = 128;
const MAX_WORDS = 512;
const MAX_UNLISTED = 50;
const MAX_UNLISTED_NAME = 128;
const MAX_DURATION_MS = 86_400_000;
const MAX_RETRY_COUNT = 5;
const MAX_CONVERT_COUNT = 10_000;
const MAX_FRAMES = 5;
/** A line of a stack in the built module of a Crowi package that is read for `crash`. */
const FRAME =
  /^\s*at\s.*\/(?:node_modules\/@crowi|packages)\/(plugin-import-notion|plugin-import-confluence|plugin-import-markdown|import-contract)\/dist\/index\.m?js:(\d{1,9}):(\d{1,9})\)?\s*$/;

const OTHER = 'other';

const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => (list as readonly unknown[]).includes(value);

const clamp = (value: unknown, max: number): number => (typeof value === 'number' && value > 0 ? Math.min(Math.round(value), max) : 0);

function jsonType(value: unknown): ImportJsonType {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (value instanceof NumberLiteral) return 'number';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'object' ? type : OTHER;
}

/** A detached copy of the words of one list that have the right shape. A list of the wrong shape is empty. */
function words(read: () => unknown, accepts: (word: string) => boolean): Set<string> {
  const kept = new Set<string>();
  try {
    const list = read();
    if (!Array.isArray(list)) return kept;
    for (let i = 0; i < Math.min(list.length, MAX_WORDS); i += 1) {
      const word: unknown = list[i];
      if (typeof word === 'string' && accepts(word)) kept.add(word);
    }
  } catch {
    kept.clear();
  }
  return kept;
}

const compare = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);
const compareKeys = (a: readonly (string | number)[], b: readonly (string | number)[]): number => {
  for (let i = 0; i < a.length; i += 1) {
    const order = compare(a[i], b[i]);
    if (order !== 0) return order;
  }
  return 0;
};

/** The entry of `key` in `map`, made by `make` the first time. */
function entryOf<T>(map: Map<string, T>, key: readonly (string | number)[], make: () => T): T {
  const id = JSON.stringify(key);
  let entry = map.get(id);
  if (entry === undefined) {
    entry = make();
    map.set(id, entry);
  }
  return entry;
}

const countCodes = (counts: Map<string, number>) => [...counts].sort(([a], [b]) => compare(a, b)).map(([code, count]) => ({ code, count }));

/** Accumulates one run; nothing it holds grows with the number of events. */
export function createImportTrialCollector(options: { now?: () => number } = {}): ImportTrialCollector {
  const now = options.now ?? (() => performance.now());

  let allowed = false;
  let requestWords = new Set<string>();
  let fieldWords = new Set<string>();
  let diagnosticWords = new Set<string>();
  let kindWords = new Map<ImportConvertCategory, Set<string>>();

  let stage: ImportTrialStage = 'setup';
  let stageSince = now();
  const stageTimes = new Map<ImportTrialStage, number>();

  let phase: { name: ImportObservedPhase; since: number } | null = null;
  let lastPhase: ImportObservedPhase | null = null;
  let lastRequest: string | null = null;
  const phaseTimes = new Map<ImportObservedPhase, number>();

  const records = Object.fromEntries(STREAM_KINDS.map((kind) => [kind, 0])) as Record<StreamKind, number>;
  let blobs = 0;
  const checkDiagnostics = new Map<string, number>();
  const diagnostics = new Map<string, number>();
  const requests = new Map<string, ImportTrialObservations['requests'][number]>();
  const shapes = new Map<string, ImportTrialObservations['shapes'][number]>();
  const conversions = new Map<string, ImportTrialObservations['conversions'][number]>();
  const unlisted = new Map<string, { category: ImportConvertCategory; kind: string }>();
  let unlistedChecked = false;
  let invalidEvents = 0;
  let crash: ImportTrialObservations['crash'] = null;

  const endPhase = (): void => {
    if (!phase) return;
    phaseTimes.set(phase.name, (phaseTimes.get(phase.name) ?? 0) + now() - phase.since);
    phase = null;
  };

  const diagnosticCode = (code: unknown): string =>
    typeof code === 'string' && (diagnosticWords.has(code) || UNRESOLVED_LINK_CODES.includes(code) || isImportBundleErrorCode(code)) ? code : OTHER;

  const addCode = (counts: Map<string, number>, code: unknown): void => {
    const kept = diagnosticCode(code);
    counts.set(kept, (counts.get(kept) ?? 0) + 1);
  };

  const word = (list: Set<string>, value: unknown): string => (typeof value === 'string' && list.has(value) ? value : OTHER);

  /** Counts a public event. Each property is read once; anything read wrong makes it invalid. */
  function accept(event: unknown): void {
    const { type } = event as { type?: unknown };
    if (type === 'phase') {
      const { phase: name } = event as { phase?: unknown };
      if (!oneOf(PHASES, name)) invalidEvents += 1;
      else {
        endPhase();
        phase = { name, since: now() };
        lastPhase = name;
      }
    } else if (type === 'shape') {
      const { request, field, expected, problem, value } = event as Record<string, unknown>;
      if (!oneOf(JSON_TYPES, expected) || !oneOf(PROBLEMS, problem)) {
        invalidEvents += 1;
        return;
      }
      const shape = { request: word(requestWords, request), field: word(fieldWords, field), expected, actual: jsonType(value), problem };
      entryOf(shapes, [shape.request, shape.field, shape.expected, shape.actual, shape.problem], () => ({ ...shape, count: 0 })).count += 1;
    } else if (type === 'convert') {
      const { category, kind, result, count } = event as Record<string, unknown>;
      if (!oneOf(CATEGORIES, category) || !oneOf(RESULTS, result)) {
        invalidEvents += 1;
        return;
      }
      const whole = typeof count === 'number' ? Math.round(count) : 1;
      const amount = whole >= 1 && whole <= MAX_CONVERT_COUNT ? whole : 1;
      const declared = kindWords.get(category);
      const known = typeof kind === 'string' && declared?.has(kind) === true;
      if (!known && typeof kind === 'string' && kind !== '' && kind.length <= MAX_UNLISTED_NAME && !unlistedChecked && unlisted.size < MAX_UNLISTED) {
        entryOf(unlisted, [category, kind], () => ({ category, kind }));
      }
      const converted = { category, kind: known ? (kind as string) : OTHER, result };
      entryOf(conversions, [converted.category, converted.kind, converted.result], () => ({ ...converted, count: 0 })).count += amount;
    } else {
      invalidEvents += 1;
    }
  }

  function request(event: ImportRequestEvent): void {
    const label = word(requestWords, event.request);
    const whole = Math.round(event.status ?? 0);
    const status = whole >= 100 && whole <= 599 ? whole : null;
    const reason = event.reason === null || oneOf(REASONS, event.reason) ? event.reason : 'transport';
    const durationMs = clamp(event.durationMs, MAX_DURATION_MS);
    const entry = entryOf(requests, [label, status ?? -1, reason ?? ''], () => ({
      request: label,
      status,
      reason,
      count: 0,
      retries: 0,
      retried: { rate_limited: 0, server_error: 0, transport: 0, timeout: 0 },
      totalMs: 0,
      maxMs: 0,
    }));
    entry.count += 1;
    for (const cause of RETRY_CAUSES) {
      const retried = clamp(event.retried[cause], MAX_RETRY_COUNT);
      entry.retried[cause] += retried;
      entry.retries += retried;
    }
    entry.totalMs += durationMs;
    entry.maxMs = Math.max(entry.maxMs, durationMs);
    lastRequest = label;
  }

  function crashFrames(error: unknown): { package: string; line: number; column: number }[] {
    const { stack, name, message } = error as { stack?: unknown; name?: unknown; message?: unknown };
    if (typeof stack !== 'string' || typeof name !== 'string' || typeof message !== 'string') return [];
    const header = message === '' ? name : `${name}: ${message}`;
    // Only the lines after the header are read, so a message that looks like a stack is not.
    if (!stack.startsWith(header) || (stack.length !== header.length && stack[header.length] !== '\n')) return [];
    const frames: { package: string; line: number; column: number }[] = [];
    for (const line of stack.slice(header.length).split('\n')) {
      const found = FRAME.exec(line.replaceAll('\\', '/'));
      if (found) frames.push({ package: `@crowi/${found[1]}`, line: Number(found[2]), column: Number(found[3]) });
      if (frames.length === MAX_FRAMES) break;
    }
    return frames;
  }

  return {
    allowDeclarations() {
      allowed = true;
    },
    declare(vocabulary) {
      if (!allowed) return;
      const list = (read: (source: Record<string, unknown>) => unknown) =>
        words(
          () => read(vocabulary as Record<string, unknown>),
          (candidate) => WORD.test(candidate),
        );
      requestWords = list((source) => source.requests);
      fieldWords = list((source) => source.fields);
      diagnosticWords = words(
        () => (vocabulary as Record<string, unknown>).diagnostics,
        (code) => code.length <= MAX_DIAGNOSTIC_CODE && DIAGNOSTIC_CODE.test(code),
      );
      kindWords = new Map(CATEGORIES.map((category) => [category, list((source) => (source.kinds as Record<string, unknown> | undefined)?.[category])]));
    },
    stage(next) {
      const at = now();
      stageTimes.set(stage, (stageTimes.get(stage) ?? 0) + at - stageSince);
      stage = next;
      stageSince = at;
    },
    channel() {
      let open = true;
      const observe = ((event: ImportObservationEvent): undefined => {
        if (!open) return undefined;
        try {
          accept(event);
        } catch {
          invalidEvents += 1;
        }
        return undefined;
      }) as ObservedRequestSink;
      observe[REQUEST_EVENT_SINK] = (event) => {
        if (!open) return;
        try {
          request(event);
        } catch {
          invalidEvents += 1;
        }
      };
      return {
        observe,
        close() {
          if (!open) return;
          open = false;
          endPhase();
        },
      };
    },
    checkDiagnostic: (code) => addCode(checkDiagnostics, code),
    record(record) {
      const { kind } = record as { kind: StreamKind };
      if (!STREAM_KINDS.includes(kind)) return;
      records[kind] += 1;
      if (record.kind === 'diagnostic') addCode(diagnostics, record.code);
    },
    blob() {
      blobs += 1;
    },
    crash(error) {
      if (crash) return;
      let kind: NonNullable<ImportTrialObservations['crash']>['error'] = OTHER;
      let frames: NonNullable<ImportTrialObservations['crash']>['frames'] = [];
      try {
        const type: unknown = Object.getPrototypeOf(error)?.constructor?.name;
        if (oneOf(CRASH_ERRORS, type)) kind = type;
        frames = crashFrames(error);
      } catch {
        // What cannot be read is left out.
      }
      crash = { error: kind, frames };
    },
    dropUnlisted(isSecret) {
      for (const [key, { kind }] of unlisted) {
        let secret = true;
        try {
          secret = isSecret(kind);
        } catch {
          // Treated as a secret.
        }
        if (secret) unlisted.delete(key);
      }
      unlistedChecked = true;
    },
    snapshot() {
      const at = now();
      const stages = new Map(stageTimes);
      stages.set(stage, (stages.get(stage) ?? 0) + at - stageSince);
      const phases = new Map(phaseTimes);
      if (phase) phases.set(phase.name, (phases.get(phase.name) ?? 0) + at - phase.since);
      return {
        stage,
        stages: [...stages].sort(([a], [b]) => compare(a, b)).map(([name, ms]) => ({ stage: name, durationMs: clamp(ms, MAX_DURATION_MS) })),
        phases: [...phases].sort(([a], [b]) => compare(a, b)).map(([name, ms]) => ({ phase: name, durationMs: clamp(ms, MAX_DURATION_MS) })),
        lastPhase,
        lastRequest,
        records: { ...records },
        blobs,
        checkDiagnostics: countCodes(checkDiagnostics),
        diagnostics: countCodes(diagnostics),
        requests: [...requests.values()]
          .sort((a, b) => compareKeys([a.request, a.status ?? -1, a.reason ?? ''], [b.request, b.status ?? -1, b.reason ?? '']))
          .map((entry) => ({ ...entry, retried: { ...entry.retried } })),
        shapes: [...shapes.values()]
          .sort((a, b) => compareKeys([a.request, a.field, a.expected, a.actual, a.problem], [b.request, b.field, b.expected, b.actual, b.problem]))
          .map((entry) => ({ ...entry })),
        conversions: [...conversions.values()]
          .sort((a, b) => compareKeys([a.category, a.kind, a.result], [b.category, b.kind, b.result]))
          .map((entry) => ({ ...entry })),
        invalidEvents,
        crash: crash && { error: crash.error, frames: crash.frames.map((frame) => ({ ...frame })) },
      };
    },
    unlisted: () => (unlistedChecked ? [...unlisted.values()].sort((a, b) => compareKeys([a.category, a.kind], [b.category, b.kind])) : []),
  };
}

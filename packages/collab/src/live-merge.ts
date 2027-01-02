import { diffChars, diffLines } from 'diff';

/**
 * Three-way merge of a full-body write into a live document: `base` (what the writer read), `theirs` (what it sent) and
 * `ours` (the live text). The writer's change, `base -> theirs`, is moved onto `ours`; `theirs` is never compared with
 * `ours` directly, because text typed after the writer read `base` would then look like a deletion by the writer.
 *
 * A CRDT merges everything without ever reporting a conflict, so overlap is detected here, on line hunks in `base`
 * coordinates, before the document is touched.
 */

/** Longest `base` / `ours` / `theirs` merged, in UTF-16 units. */
export const LIVE_WRITE_MAX_CHARS = 500_000;
/** `diffLines` edit distance past which a merge is not attempted. */
const LIVE_WRITE_MAX_LINE_EDITS = 2_000;
/** Longest side of one hunk still refined to a character diff; a longer one is replaced whole. */
export const LIVE_WRITE_MAX_CHAR_DIFF_SPAN = 4_000;
/** Total length handed to `diffChars` by one write; hunks past it are replaced whole. */
const LIVE_WRITE_MAX_CHAR_DIFF_TOTAL = 40_000;
/** Total length `dropsAbsorbedInput` hands to `diffChars` in one call, a few hundred milliseconds at worst. */
const LIVE_WRITE_MAX_GUARD_DIFF_TOTAL = 160_000;
/** `diffChars` edit distance past which a hunk is replaced whole. */
const LIVE_WRITE_MAX_CHAR_EDITS = 1_000;
/**
 * Upper bound on the time one `diffLines` call may block, inside the synchronous section too. Its cost grows with the
 * lines that differ, not with the length between the first and the last of them, so there is no limit on the latter.
 */
const LIVE_WRITE_LINE_DIFF_TIMEOUT_MS = 250;

/** One edit of the live text, in the UTF-16 coordinates of the text before any edit is applied. */
export type LiveTextOp = Readonly<{ index: number; deleteLength: number; insert: string }>;

/** Replace `[start, end)` of the base with `text`. `span` is every position the same edit could have been placed at. */
type Hunk = Readonly<{ start: number; end: number; text: string; span: readonly [number, number] }>;

/** A writer's hunk with its character-level edits, relative to the hunk's start. */
type PreparedHunk = Hunk & Readonly<{ ops: readonly LiveTextOp[] }>;

export type PreparedTheirs = Readonly<{ kind: 'prepared'; base: string; theirs: string; hunks: readonly PreparedHunk[] }>;

/** Lines of `base`, numbered from 1, both ends included. */
export type LineRange = Readonly<{ start: number; end: number }>;

/** The lines of `base` holding unsaved edits, first `LIVE_WRITE_MAX_AVOID_RANGES` runs of them. */
export type AvoidLines = Readonly<{ lines: readonly LineRange[]; truncated: boolean }>;

/** How many runs of lines a conflict reports. */
export const LIVE_WRITE_MAX_AVOID_RANGES = 20;

export type LiveMergeResult =
  | Readonly<{ kind: 'clean'; merged: string; ops: readonly LiveTextOp[] }>
  /** `avoidLines` is absent when the conflict was not found by comparing hunks, or `base` has no lines. */
  | Readonly<{ kind: 'conflict'; avoidLines?: AvoidLines }>
  | Readonly<{ kind: 'too-complex' }>;

const isLineStart = (text: string, index: number): boolean => index === 0 || text[index - 1] === '\n';

/** Start of the line that ends at `end` (which is itself a line boundary, or the end of the text). */
const lineStartBefore = (text: string, end: number): number => (end >= 2 ? text.lastIndexOf('\n', end - 2) + 1 : 0);

/** The lengths of the whole lines both texts start with and end with; the two never overlap. */
function commonLines(base: string, other: string): { prefix: number; suffix: number } {
  const shorter = Math.min(base.length, other.length);
  let same = 0;
  while (same < shorter && base.charCodeAt(same) === other.charCodeAt(same)) same += 1;
  const prefix = same > 0 ? base.lastIndexOf('\n', same - 1) + 1 : 0;

  const room = shorter - prefix;
  let suffix = 0;
  while (suffix < room && base.charCodeAt(base.length - 1 - suffix) === other.charCodeAt(other.length - 1 - suffix)) suffix += 1;
  if (suffix > 0 && !(isLineStart(base, base.length - suffix) && isLineStart(other, other.length - suffix))) {
    const newline = base.indexOf('\n', base.length - suffix);
    suffix = newline === -1 ? 0 : base.length - newline - 1;
  }
  return { prefix, suffix };
}

/** `text` cut after each newline; the last piece may have none. */
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** End of the line that starts at `start`, its newline included. */
const lineEndAfter = (text: string, start: number): number => {
  const newline = text.indexOf('\n', start);
  return newline === -1 ? text.length : newline + 1;
};

/** The end of an insertion or deletion once moved as far down as it can go without changing its result. */
function latestEnd(base: string, start: number, end: number, text: string, ceiling: number): number {
  if (start === end) {
    const lines = splitLines(text);
    let at = start;
    for (let passed = 0; at < base.length; passed += 1) {
      const next = lines[passed % lines.length];
      const after = at + next.length;
      if (after >= ceiling || !base.startsWith(next, at) || !(next.endsWith('\n') || after === base.length)) break;
      at = after;
    }
    return at;
  }
  let from = start;
  let until = end;
  while (until < base.length) {
    const fromEnd = lineEndAfter(base, from);
    const untilEnd = lineEndAfter(base, until);
    if (untilEnd >= ceiling || base.slice(from, fromEnd) !== base.slice(until, untilEnd)) break;
    from = fromEnd;
    until = untilEnd;
  }
  return until;
}

/**
 * Where a diff puts an insertion or deletion inside a run of equal lines is arbitrary, so both sides move theirs to the
 * earliest position; otherwise the same edit made twice would not compare equal. `span` runs from there to the latest
 * such position, which may lie past the one the diff chose. `floor` and `ceiling` keep a hunk from sliding into its
 * neighbours.
 */
function canonical(base: string, start: number, end: number, text: string, floor: number, ceiling: number): Hunk {
  if (start !== end && text !== '') return { start, end, text, span: [start, end] };
  const latest = latestEnd(base, start, end, text, ceiling);
  let at = start;
  let until = end;
  if (start === end) {
    // Only whole lines rotate, so the inserted text is rotated by index and rebuilt once.
    const lines = splitLines(text);
    let rotated = 0;
    while (at > 0) {
      const previous = lineStartBefore(base, at);
      const last = lines[lines.length - 1 - (rotated % lines.length)];
      if (previous <= floor || at - previous !== last.length || !base.startsWith(last, previous)) break;
      at = previous;
      rotated += 1;
    }
    const cut = lines.length - (rotated % lines.length);
    const moved = lines.slice(cut).join('') + lines.slice(0, cut).join('');
    return { start: at, end: at, text: moved, span: [at, latest] };
  }
  while (at > 0) {
    const previous = lineStartBefore(base, at);
    const lastStart = lineStartBefore(base, until);
    const length = at - previous;
    if (previous <= floor || until - lastStart !== length || base.slice(previous, at) !== base.slice(lastStart, until)) break;
    at = previous;
    until -= length;
  }
  return { start: at, end: until, text, span: [at, latest] };
}

type Replacement = Readonly<{ start: number; end: number; text: string }>;

/** The changes of a diff as replacements of its old text, which starts at `offset`; adjacent changes become one. */
function replacements(changes: ReturnType<typeof diffChars>, offset: number): Replacement[] {
  const found: Replacement[] = [];
  let cursor = offset;
  let current: { start: number; end: number; text: string } | null = null;
  for (const change of changes) {
    // `change.count` counts tokens (lines in a line diff); offsets are UTF-16 units.
    if (!change.added && !change.removed) {
      if (current) found.push(current);
      current = null;
      cursor += change.value.length;
      continue;
    }
    current ??= { start: cursor, end: cursor, text: '' };
    if (change.removed) {
      cursor += change.value.length;
      current.end = cursor;
    } else {
      current.text += change.value;
    }
  }
  if (current) found.push(current);
  return found;
}

/** The line hunks that turn `base` into `other`, or null when finding them would cost too much. */
function lineHunks(base: string, other: string): Hunk[] | null {
  const { prefix, suffix } = commonLines(base, other);
  const baseMiddle = base.slice(prefix, base.length - suffix);
  const otherMiddle = other.slice(prefix, other.length - suffix);
  if (baseMiddle === '' && otherMiddle === '') return [];
  const changes = diffLines(baseMiddle, otherMiddle, { maxEditLength: LIVE_WRITE_MAX_LINE_EDITS, timeout: LIVE_WRITE_LINE_DIFF_TIMEOUT_MS });
  if (!changes) return null;

  const hunks: Hunk[] = [];
  const found = replacements(changes, prefix);
  for (const [i, { start, end, text }] of found.entries()) {
    hunks.push(canonical(base, start, end, text, hunks.at(-1)?.end ?? -1, found[i + 1]?.start ?? Number.POSITIVE_INFINITY));
  }
  return hunks;
}

/** The character edits from `before` to `after`, or null when they are too far apart. */
function charOps(before: string, after: string): LiveTextOp[] | null {
  const changes = diffChars(before, after, { maxEditLength: LIVE_WRITE_MAX_CHAR_EDITS });
  if (!changes) return null;
  return replacements(changes, 0).map(({ start, end, text }) => ({ index: start, deleteLength: end - start, insert: text }));
}

const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Everything of a merge that depends only on `base` and `theirs`, computed ahead of the synchronous section. Both must
 * have gone through `normalizeBodyNewlines`.
 */
export async function prepareTheirs(
  input: Readonly<{ base: string; theirs: string }>,
  yieldEach: () => Promise<void> = nextTick,
): Promise<PreparedTheirs | Readonly<{ kind: 'too-complex' }>> {
  const { base, theirs } = input;
  if (base.length > LIVE_WRITE_MAX_CHARS || theirs.length > LIVE_WRITE_MAX_CHARS) return { kind: 'too-complex' };
  const hunks = lineHunks(base, theirs);
  if (!hunks) return { kind: 'too-complex' };

  const prepared: PreparedHunk[] = [];
  let diffed = 0;
  for (const hunk of hunks) {
    const before = base.slice(hunk.start, hunk.end);
    const size = before.length + hunk.text.length;
    let ops: LiveTextOp[] | null = null;
    if (
      before.length <= LIVE_WRITE_MAX_CHAR_DIFF_SPAN &&
      hunk.text.length <= LIVE_WRITE_MAX_CHAR_DIFF_SPAN &&
      diffed + size <= LIVE_WRITE_MAX_CHAR_DIFF_TOTAL
    ) {
      diffed += size;
      ops = charOps(before, hunk.text);
    }
    prepared.push({ ...hunk, ops: ops ?? [{ index: 0, deleteLength: before.length, insert: hunk.text }] });
    await yieldEach();
  }
  return { kind: 'prepared', base, theirs, hunks: prepared };
}

const sameHunk = (a: Hunk, b: Hunk): boolean => a.start === b.start && a.end === b.end && a.text === b.text;

/** Overlapping or merely adjacent, anywhere either edit could sit. */
const touches = (a: Hunk, b: Hunk): boolean => a.span[0] <= b.span[1] && b.span[0] <= a.span[1];

/**
 * Every line of `base` a one-line edit could not touch without conflicting: line `[s, e]` (its newline included) is
 * picked when `touches` would hold for a hunk spanning exactly that, so the neighbours of an edit come with it. `unsaved`
 * is in ascending order, so one walk down `base` finds them all.
 */
function avoidedLines(base: string, unsaved: readonly Hunk[]): AvoidLines | undefined {
  const lines: Array<{ start: number; end: number }> = [];
  let truncated = false;
  let line = 1;
  let lineStart = 0;
  for (const { span } of unsaved) {
    const [from, to] = span;
    let lineEnd = lineEndAfter(base, lineStart);
    while (lineEnd < from) {
      lineStart = lineEnd;
      lineEnd = lineEndAfter(base, lineStart);
      line += 1;
    }
    if (lineStart >= base.length) break;
    let last = line;
    for (let next = lineEnd; next < base.length && next <= to; next = lineEndAfter(base, next)) last += 1;

    const previous = lines.at(-1);
    if (previous && previous.end + 1 >= line) {
      previous.end = Math.max(previous.end, last);
    } else if (lines.length < LIVE_WRITE_MAX_AVOID_RANGES) {
      lines.push({ start: line, end: last });
    } else {
      truncated = true;
      break;
    }
  }
  return lines.length > 0 ? { lines, truncated } : undefined;
}

/** `text` with non-overlapping replacements applied; `edits` are in ascending order of their start. */
function splice(text: string, edits: readonly Replacement[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(text.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Where the newlines `text` ends with start. */
const trailingNewlinesStart = (text: string): number => {
  let at = text.length;
  while (at > 0 && text[at - 1] === '\n') at -= 1;
  return at;
};

/** `ops` on `aligned`, moved onto `ours`, which is `aligned` with fewer newlines at its end. */
function onShorterEnd(ops: readonly LiveTextOp[], aligned: string, ours: string): LiveTextOp[] {
  const reaching = ops.filter((op) => op.index + op.deleteLength > ours.length);
  if (reaching.length === 0) return [...ops];
  const index = Math.min(ours.length, reaching[0].index);
  const end = splice(
    aligned.slice(index),
    reaching.map((op) => ({ start: op.index - index, end: op.index - index + op.deleteLength, text: op.insert })),
  );
  const kept = ops.filter((op) => op.index + op.deleteLength <= ours.length);
  return [...kept, { index, deleteLength: ours.length - index, insert: end }];
}

/**
 * Move the prepared change onto `ours`. Synchronous: the caller applies the ops to the document it read `ours` from
 * without letting anything else run in between. A hunk `ours` already holds produces no op. `ops` are in ascending
 * order, so they are applied from the last to the first.
 *
 * Blank lines added or removed at the very end of `ours` are invisible in the editor, yet count as an unsaved edit of
 * the last line. When they are what stands in the way, the change is merged as if `ours` ended the way `base` does, and
 * the end `ours` has is kept.
 */
export function mergeWithOurs(prepared: PreparedTheirs, ours: string): LiveMergeResult {
  const { base, theirs } = prepared;
  const direct = mergeHunks(prepared, ours);
  if (direct.kind !== 'conflict') return direct;
  const baseEnd = base.slice(trailingNewlinesStart(base));
  const aligned = ours.slice(0, trailingNewlinesStart(ours)) + baseEnd;
  // A writer that changed the end as well is not second-guessed: which blank lines are whose cannot be told apart.
  if (aligned === ours || theirs.slice(trailingNewlinesStart(theirs)) !== baseEnd) return direct;
  const result = mergeHunks(prepared, aligned);
  // Lines reported from the aligned text leave out the blank lines at the end, which were not what stood in the way.
  if (result.kind === 'conflict' && result.avoidLines) return result;
  if (result.kind !== 'clean') return direct;

  // A longer `ours` starts with `aligned`, so the ops hold for it as they are.
  const ops = aligned.length > ours.length ? onShorterEnd(result.ops, aligned, ours) : result.ops;
  const merged = splice(
    ours,
    ops.map((op) => ({ start: op.index, end: op.index + op.deleteLength, text: op.insert })),
  );
  return merged === '' ? direct : { kind: 'clean', merged, ops };
}

function mergeHunks(prepared: PreparedTheirs, ours: string): LiveMergeResult {
  const { base } = prepared;
  if (ours.length > LIVE_WRITE_MAX_CHARS) return { kind: 'too-complex' };
  const unsaved = lineHunks(base, ours);
  if (!unsaved) return { kind: 'too-complex' };

  const applied: PreparedHunk[] = [];
  const ops: LiveTextOp[] = [];
  for (const hunk of prepared.hunks) {
    if (unsaved.some((other) => sameHunk(hunk, other))) continue;
    if (unsaved.some((other) => touches(hunk, other))) {
      // All of them, not only the one hit: avoiding just that one would run into the next.
      const avoidLines = avoidedLines(base, unsaved);
      return avoidLines ? { kind: 'conflict', avoidLines } : { kind: 'conflict' };
    }
    let at = hunk.start;
    for (const other of unsaved) {
      if (other.end < hunk.start) at += other.text.length - (other.end - other.start);
    }
    // A wrong position would overwrite someone's typing.
    if (ours.slice(at, at + (hunk.end - hunk.start)) !== base.slice(hunk.start, hunk.end)) return { kind: 'conflict' };
    applied.push(hunk);
    for (const op of hunk.ops) ops.push({ ...op, index: at + op.index });
  }

  const merged = splice(
    ours,
    ops.map((op) => ({ start: op.index, end: op.index + op.deleteLength, text: op.insert })),
  );
  const expected = splice(
    base,
    [...unsaved, ...applied].sort((a, b) => a.start - b.start || a.end - b.end),
  );
  // An empty body cannot be saved, and the document cannot be rolled back once edited.
  if (merged === '' || merged !== expected) return { kind: 'conflict' };
  return { kind: 'clean', merged, ops };
}

export async function mergeThreeWay(input: Readonly<{ base: string; ours: string; theirs: string }>): Promise<LiveMergeResult> {
  const prepared = await prepareTheirs({ base: input.base, theirs: input.theirs });
  if (prepared.kind === 'too-complex') return prepared;
  return mergeWithOurs(prepared, input.ours);
}

/** Runs shorter than this are coincidences of a character diff, not text that was kept. */
const KEPT_RUN_CHARS = 3;

const visibleLength = (text: string): number => text.replace(/\s/g, '').length;

const charDiffCost = (before: number, after: number): number =>
  before > LIVE_WRITE_MAX_CHAR_DIFF_SPAN || after > LIVE_WRITE_MAX_CHAR_DIFF_SPAN ? 0 : before + after;

/** The ranges of `text` that `source` does not have. */
function addedRanges(source: string, text: string): Array<[number, number]> {
  if (source.length > LIVE_WRITE_MAX_CHAR_DIFF_SPAN || text.length > LIVE_WRITE_MAX_CHAR_DIFF_SPAN) return [[0, text.length]];
  const ops = charOps(source, text);
  if (!ops) return [[0, text.length]];
  const ranges: Array<[number, number]> = [];
  let delta = 0;
  for (const op of ops) {
    if (op.insert !== '') ranges.push([op.index + delta, op.index + delta + op.insert.length]);
    delta += op.insert.length - op.deleteLength;
  }
  return ranges;
}

/**
 * Whether at least half of the characters added in `ranges` of `body` are still there once its `[from, to)` has become
 * `after`; what lies outside that window is untouched.
 */
function survives(body: string, ranges: Array<[number, number]>, from: number, to: number, after: string): boolean {
  let total = 0;
  let remaining = 0;
  const inside: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const clippedStart = Math.max(start, from);
    const clippedEnd = Math.max(clippedStart, Math.min(end, to));
    const length = visibleLength(body.slice(start, end));
    const within = visibleLength(body.slice(clippedStart, clippedEnd));
    total += length;
    remaining += length - within;
    if (within > 0) inside.push([clippedStart - from, clippedEnd - from]);
  }
  if (remaining * 2 >= total) return true;
  const before = body.slice(from, to);
  if (before.length > LIVE_WRITE_MAX_CHAR_DIFF_SPAN || after.length > LIVE_WRITE_MAX_CHAR_DIFF_SPAN) return false;
  const changes = diffChars(before, after, { maxEditLength: LIVE_WRITE_MAX_CHAR_EDITS });
  if (!changes) return false;
  const kept: Array<[number, number]> = [];
  let cursor = 0;
  for (const change of changes) {
    if (change.added) continue;
    if (!change.removed) kept.push([cursor, cursor + change.value.length]);
    cursor += change.value.length;
  }
  for (const [start, end] of inside) {
    const length = visibleLength(before.slice(start, end));
    for (const [keptStart, keptEnd] of kept) {
      const overlap = visibleLength(before.slice(Math.max(start, keptStart), Math.max(start, Math.min(end, keptEnd))));
      if (overlap >= Math.min(KEPT_RUN_CHARS, length)) remaining += overlap;
    }
  }
  return remaining * 2 >= total;
}

/** Rules, table separators and code fences: found again in unrelated text. */
const isMarkupLine = (line: string): boolean => /^\s*(```|~~~)/.test(line) || !/[\p{L}\p{N}]/u.test(line);

/**
 * Whether `after` holds at least half of the lines that turning `original` into `text` removed: the input there was a
 * deletion, and it is being undone.
 */
function bringsBack(original: string, text: string, after: string): boolean {
  const left = new Set(text.split('\n'));
  const removed = original.split('\n').filter((line) => !left.has(line) && !isMarkupLine(line));
  const present = new Set(after.split('\n'));
  let total = 0;
  let back = 0;
  for (const line of removed) {
    const length = visibleLength(line);
    total += length;
    if (present.has(line)) back += length;
  }
  return total > 0 && back * 2 >= total;
}

/** What `edits` of `body` insert at `at`, or with only blank lines between them and it. */
function insertedAround(body: string, edits: readonly Hunk[], at: number): string {
  const near = ({ span: [from, to] }: Hunk) => body.slice(Math.min(to, at), Math.max(from, at)).trim() === '' || (from <= at && to >= at);
  let first = edits.findIndex(near);
  if (first === -1) return '';
  let last = first;
  const blankAfter = (i: number) => body.slice(edits[i].end, edits[i + 1].start).trim() === '';
  while (first > 0 && blankAfter(first - 1)) first -= 1;
  while (last < edits.length - 1 && blankAfter(last)) last += 1;
  return edits
    .slice(first, last + 1)
    .map((edit) => edit.text)
    .join('');
}

/**
 * `body` is a saved revision holding input its writer never sent (`liveWriteBase` is what it did send). When that writer's
 * next body only merges against `body` itself, this says whether it would wipe out one of those blocks of other people's
 * input, or bring back what they deleted: a rewrite of the block's surroundings that keeps nothing of it is
 * indistinguishable from a writer that never read it. What is too large to judge counts as wiped out. All three must have
 * gone through `normalizeBodyNewlines`.
 */
export function dropsAbsorbedInput(input: Readonly<{ liveWriteBase: string; body: string; theirs: string }>): boolean {
  const { liveWriteBase, body, theirs } = input;
  if (Math.max(liveWriteBase.length, body.length, theirs.length) > LIVE_WRITE_MAX_CHARS) return true;
  const absorbed = lineHunks(liveWriteBase, body);
  const edits = lineHunks(body, theirs);
  if (!absorbed || !edits) return true;
  let delta = 0;
  let diffed = 0;
  for (const block of absorbed) {
    const start = block.start + delta;
    const end = start + block.text.length;
    delta += block.text.length - (block.end - block.start);
    const original = liveWriteBase.slice(block.start, block.end);
    if (block.text === '') {
      if (bringsBack(original, '', insertedAround(body, edits, start))) return true;
      continue;
    }
    // A line in common splits one removal into several edits, so all edits reaching into the block are judged together.
    const reaching = edits.filter((edit) => edit.start < end && edit.end > start);
    if (reaching.length === 0) continue;
    const from = reaching[0].start;
    const to = reaching[reaching.length - 1].end;
    const after = splice(
      body.slice(from, to),
      reaching.map((edit) => ({ start: edit.start - from, end: edit.end - from, text: edit.text })),
    );
    if (bringsBack(original, block.text, after)) return true;
    // Both are whole lines.
    if (`\n${after}`.includes(`\n${block.text}`)) continue;
    // The character diffs below block the event loop; a side past the span is not diffed.
    diffed += charDiffCost(original.length, block.text.length) + charDiffCost(to - from, after.length);
    if (diffed > LIVE_WRITE_MAX_GUARD_DIFF_TOTAL) return true;
    const added = addedRanges(original, block.text);
    const ranges = added.map(([a, b]): [number, number] => [start + a, start + b]);
    if (!survives(body, ranges, from, to, after)) return true;
  }
  return false;
}

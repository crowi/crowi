import { COLLAB_LIVE_EDIT_MAX_SPANS } from '@crowi/api-contract';
import * as Y from 'yjs';
import type { LiveTextOp } from './live-merge';

/** Where a live write changed the text, in positions that survive later edits. No text of the document is kept. */
export type LiveChangeRuns = Readonly<{
  /** One per op, the first `COLLAB_LIVE_EDIT_MAX_SPANS`. A deletion has the same value as `start` and `end`. */
  spans: ReadonlyArray<Readonly<{ start: unknown; end: unknown }>>;
  /** Where the last change ends. */
  last: unknown;
  /** Places changed, a run of the same or adjacent lines counting once. */
  total: number;
}>;

const toJson = (text: Y.Text, index: number, assoc: number): unknown => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index, assoc));

/** Bound to the character on its right; at the end of the text, to the one on its left. */
const pointAt = (text: Y.Text, index: number): unknown => (index < text.length ? toJson(text, index, 0) : toJson(text, index, -1));

/** Line numbers (from 0) of ascending positions in `body`, found in one pass. */
function lineCounter(body: string): (position: number) => number {
  let cursor = 0;
  let line = 0;
  return (position) => {
    while (cursor < position) {
      if (body.charCodeAt(cursor) === 10) line += 1;
      cursor += 1;
    }
    return line;
  };
}

/**
 * Describe what `ops` changed, once they were applied to `text`. `ops` are in ascending order of their index in the
 * text before the change, the order `mergeWithOurs` returns them in; positions are UTF-16 units, as in `Y.Text`.
 */
export function describeLiveChange(text: Y.Text, ops: readonly LiveTextOp[]): LiveChangeRuns {
  const lineOf = lineCounter(text.toString());
  const spans: Array<{ start: unknown; end: unknown }> = [];
  let last: unknown = null;
  let total = 0;
  let lastLine = Number.NEGATIVE_INFINITY;
  let delta = 0;

  for (const [i, op] of ops.entries()) {
    // Finding a position walks the text, so only the ones that are sent are looked up.
    const kept = spans.length < COLLAB_LIVE_EDIT_MAX_SPANS;
    const isLast = i === ops.length - 1;
    const from = op.index + delta;
    const to = from + op.insert.length;
    delta += op.insert.length - op.deleteLength;

    // A body without a final newline gets its additions as a newline followed by the text.
    let start = from;
    while (start < to && op.insert.charCodeAt(start - from) === 10) start += 1;

    let firstLine: number;
    let endLine: number;
    if (start >= to) {
      if (kept || isLast) last = pointAt(text, from);
      if (kept) spans.push({ start: last, end: last });
      firstLine = lineOf(from);
      endLine = firstLine;
    } else {
      if (kept || isLast) last = toJson(text, to, -1);
      if (kept) spans.push({ start: toJson(text, start, 0), end: last });
      firstLine = lineOf(start);
      endLine = lineOf(to - 1);
    }
    if (firstLine > lastLine + 1) total += 1;
    lastLine = Math.max(lastLine, endLine);
  }
  return { spans, last, total };
}

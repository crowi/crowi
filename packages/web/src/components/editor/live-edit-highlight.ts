import { type Extension, type Range, StateEffect } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import type { CollabLiveEdit } from '@crowi/api-contract';
import * as Y from 'yjs';
import { userColor } from '@/lib/collab-user-color';

/**
 * Shows where a write from outside the editor (an AI over MCP, the CLI, another browser) changed the document: a
 * background in the writer's colour on the changed text, a 2px line left of each changed line, and a name tag at the
 * end of the change. Display only: every transaction this extension dispatches carries effects and nothing else, so
 * the text, the selection, the undo history and awareness stay as they are.
 */

/** How long the colour stays before it fades, and how long the fade takes (10 seconds in all). */
export const LIVE_EDIT_HOLD_MS = 8_000;
export const LIVE_EDIT_FADE_MS = 2_000;
const LIVE_EDIT_TOTAL_MS = LIVE_EDIT_HOLD_MS + LIVE_EDIT_FADE_MS;
/** A notice can arrive over Redis before the update it describes; positions not resolvable by then are dropped. */
export const LIVE_EDIT_RESOLVE_TIMEOUT_MS = 5_000;

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
/** Lines of one change given a left line, at most; a rewrite of a whole long page does not need thousands. */
const MAX_MARKED_LINES = 2_000;

export interface LiveEditShow {
  change: CollabLiveEdit;
  /** The writer as the editor names them, e.g. "Alice の Claude Code". */
  label: string;
  /** Bring the first change to the middle of the view. */
  reveal: boolean;
}

/** Start (or restart) showing a change. */
export const showLiveEdit = StateEffect.define<LiveEditShow>();
/** Look again: the hold ended, positions may resolve now, or the time to wait for them ran out. */
const refreshLiveEdit = StateEffect.define<null>();

export interface LiveEditHighlightOptions {
  /** Whether the user asked for less motion; read each time a change is shown. */
  reducedMotion?: () => boolean;
  now?: () => number;
  /** Whether updates that reached this browser are kept out of the document for now (see `CollabInboundGate`). */
  updatesHeld?: () => boolean;
}

export interface LiveEditHighlight {
  /** Goes after `yCollab` in the extensions, so the text is in Yjs by the time it resolves positions. */
  extension: Extension;
  /** Show a change in every editor view this extension is mounted in. */
  show(request: LiveEditShow): void;
}

interface Shown {
  change: CollabLiveEdit;
  label: string;
  color: string;
  background: string;
  receivedAt: number;
  /** When the first position resolved: the hold and the fade count from here. */
  shownAt: number | null;
  /** Last resolved spans; a span with `from === to` is a deletion. */
  spans: Array<{ from: number; to: number }>;
  labelAt: number | null;
  timers: Array<ReturnType<typeof setTimeout>>;
}

const defaultReducedMotion = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches;

/** The writer's colour for the line and the background; translucent, so the text reads in both themes. */
function colorsOf(userId: string): { color: string; background: string } {
  const { color } = userColor(userId);
  return { color, background: color.replace(/\)$/, ' / 0.28)') };
}

class LabelWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly color: string,
    readonly placement: 'right' | 'below',
    readonly style: string,
    readonly className: string,
  ) {
    super();
  }

  eq(other: LabelWidget): boolean {
    return other.label === this.label && other.color === this.color && other.placement === this.placement && other.className === this.className;
  }

  toDOM(): HTMLElement {
    const root = document.createElement('span');
    root.className = `cm-live-edit-label ${this.className}`;
    root.setAttribute('aria-hidden', 'true');
    root.dataset.placement = this.placement;
    root.dataset.initialPlacement = this.placement;
    root.setAttribute('style', this.style);
    const caret = document.createElement('span');
    caret.className = 'cm-live-edit-caret';
    const name = document.createElement('span');
    name.className = 'cm-live-edit-name';
    name.textContent = this.label;
    root.append(caret, name);
    return root;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const theme = EditorView.baseTheme({
  '@keyframes crowi-live-edit-mark': { to: { backgroundColor: 'transparent' } },
  '@keyframes crowi-live-edit-line': { to: { boxShadow: 'inset 2px 0 0 transparent' } },
  '@keyframes crowi-live-edit-label': { to: { opacity: '0' } },
  '.cm-live-edit-mark': { backgroundColor: 'var(--crowi-live-edit-bg)' },
  '.cm-live-edit-line': { boxShadow: 'inset 2px 0 0 var(--crowi-live-edit-color)' },
  '.cm-live-edit-label': {
    position: 'relative',
    display: 'inline-block',
    width: '0',
    height: '1.2em',
    verticalAlign: 'text-top',
    pointerEvents: 'none',
  },
  '.cm-live-edit-mark.cm-live-edit-fading': { animation: `crowi-live-edit-mark ${LIVE_EDIT_FADE_MS}ms linear forwards` },
  '.cm-live-edit-line.cm-live-edit-fading': { animation: `crowi-live-edit-line ${LIVE_EDIT_FADE_MS}ms linear forwards` },
  '.cm-live-edit-label.cm-live-edit-fading': { animation: `crowi-live-edit-label ${LIVE_EDIT_FADE_MS}ms linear forwards` },
  '.cm-live-edit-caret': {
    position: 'absolute',
    left: '-1px',
    top: '0',
    height: '1.2em',
    borderLeft: '2px solid var(--crowi-live-edit-color)',
  },
  '.cm-live-edit-name': {
    position: 'absolute',
    zIndex: '5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: 'min(16rem, 60vw)',
    padding: '0 4px',
    borderRadius: '3px',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '11px',
    lineHeight: '1.5',
    color: 'hsl(0 0% 10%)',
    backgroundColor: 'var(--crowi-live-edit-color)',
  },
  '.cm-live-edit-label[data-placement="right"] .cm-live-edit-name': { left: '4px', top: '0' },
  '.cm-live-edit-label[data-placement="below"] .cm-live-edit-name': { left: '-1px', top: '1.3em' },
});

/** A Yjs relative position from the wire, resolved against `yText`; `null` while its item has not arrived. */
function resolvePosition(yText: Y.Text, json: unknown): number | null {
  const doc = yText.doc;
  if (!doc || json === null || typeof json !== 'object') return null;
  // A root type named by the position is looked up with `Y.Doc.get`, which would create it: only this text's is taken.
  const tname = (json as { tname?: unknown }).tname;
  if (tname !== undefined && (doc.share.get(String(tname)) as unknown) !== yText) return null;
  try {
    const position = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc);
    return position && position.type === yText ? position.index : null;
  } catch {
    return null;
  }
}

class LiveEditView {
  decorations: DecorationSet = Decoration.none;
  private shown: Shown | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly yText: Y.Text,
    private readonly options: Required<LiveEditHighlightOptions>,
    private readonly views: Set<LiveEditView>,
  ) {
    views.add(this);
  }

  update(update: ViewUpdate): void {
    let touched = false;
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(showLiveEdit)) {
          this.start(effect.value);
          touched = true;
        } else if (effect.is(refreshLiveEdit)) {
          touched = true;
        }
      }
    }
    if (!this.shown || !(touched || update.docChanged)) return;
    this.locate(update);
  }

  /** Dispatch outside of any update in progress: a timer or React effect, never this plugin's own `update`. */
  dispatchEffect(effect: StateEffect<unknown>): void {
    try {
      this.view.dispatch({ effects: effect });
    } catch {
      queueMicrotask(() => {
        if (this.views.has(this)) this.view.dispatch({ effects: effect });
      });
    }
  }

  private clearTimers(): void {
    for (const timer of this.shown?.timers ?? []) clearTimeout(timer);
  }

  private schedule(ms: number): void {
    const shown = this.shown;
    if (!shown) return;
    shown.timers.push(
      setTimeout(() => {
        if (this.shown === shown) this.dispatchEffect(refreshLiveEdit.of(null));
      }, ms),
    );
  }

  private start({ change, label }: LiveEditShow): void {
    this.clearTimers();
    const { color, background } = colorsOf(change.actor.user.id);
    this.shown = { change, label, color, background, receivedAt: this.options.now(), shownAt: null, spans: [], labelAt: null, timers: [] };
    this.awaitPositions(this.shown);
  }

  /** Gives the positions their time to resolve, which only runs while updates reach the document. */
  private awaitPositions(shown: Shown): void {
    shown.timers.push(
      setTimeout(() => {
        if (this.shown !== shown) return;
        if (this.options.updatesHeld()) {
          shown.receivedAt = this.options.now();
          this.awaitPositions(shown);
        } else {
          this.dispatchEffect(refreshLiveEdit.of(null));
        }
      }, LIVE_EDIT_RESOLVE_TIMEOUT_MS),
    );
  }

  private locate(update: ViewUpdate): void {
    const shown = this.shown;
    if (!shown) return;
    const now = this.options.now();
    if (shown.shownAt !== null && now - shown.shownAt >= LIVE_EDIT_TOTAL_MS) {
      this.clear();
      return;
    }
    // A deletion's position resolves before the deletion arrives, and would use up its time on screen unseen.
    if (shown.shownAt === null && this.options.updatesHeld()) {
      this.decorations = Decoration.none;
      return;
    }

    // The ySync plugin runs first, so Yjs holds what the view shows; when it does not, the last spans are mapped.
    if (this.yText.length === update.state.doc.length) {
      const spans: Shown['spans'] = [];
      const resolved: CollabLiveEdit['spans'] = [];
      for (const span of shown.change.spans) {
        const from = resolvePosition(this.yText, span.start);
        const to = resolvePosition(this.yText, span.end);
        if (from === null || to === null) continue;
        resolved.push(span);
        const point = JSON.stringify(span.start) === JSON.stringify(span.end);
        // A span whose characters were all deleted since has nothing left to colour.
        if (!point && to <= from) continue;
        spans.push(point ? { from, to: from } : { from, to });
      }
      shown.spans = spans;
      shown.labelAt = resolvePosition(this.yText, shown.change.last);
      // Positions get until the resolve timeout to arrive; after it, the ones still missing are no longer waited for.
      if (resolved.length < shown.change.spans.length && now - shown.receivedAt >= LIVE_EDIT_RESOLVE_TIMEOUT_MS) {
        shown.change = { ...shown.change, spans: resolved };
      }
    } else if (update.docChanged) {
      shown.spans = shown.spans.map(({ from, to }) => ({ from: update.changes.mapPos(from, 1), to: update.changes.mapPos(to, -1) }));
      shown.labelAt = shown.labelAt === null ? null : update.changes.mapPos(shown.labelAt, -1);
    }

    const anything = shown.spans.length > 0 || shown.labelAt !== null;
    if (!anything) {
      if (now - shown.receivedAt >= LIVE_EDIT_RESOLVE_TIMEOUT_MS) this.clear();
      else this.decorations = Decoration.none;
      return;
    }
    if (shown.shownAt === null) {
      shown.shownAt = now;
      this.schedule(LIVE_EDIT_HOLD_MS);
      this.schedule(LIVE_EDIT_TOTAL_MS);
    }
    this.decorations = this.build(update.state.doc, now - shown.shownAt);
    if (shown.labelAt !== null) this.view.requestMeasure({ key: this, read: measureLabels, write: placeLabels });
  }

  private build(doc: ViewUpdate['state']['doc'], elapsed: number): DecorationSet {
    const shown = this.shown;
    if (!shown) return Decoration.none;
    const style = `--crowi-live-edit-color: ${shown.color}; --crowi-live-edit-bg: ${shown.background};`;
    // The editor updates a line's element in place, and changing the timing of an animation that is running there moves
    // it forward: the fade is a class added once, and nothing else about an element changes with time.
    const extra = elapsed >= LIVE_EDIT_HOLD_MS && !this.options.reducedMotion() ? ' cm-live-edit-fading' : '';
    const ranges: Range<Decoration>[] = [];
    const lines = new Set<number>();
    const markLine = (lineNumber: number) => {
      if (lines.has(lineNumber) || lines.size >= MAX_MARKED_LINES) return;
      lines.add(lineNumber);
      ranges.push(Decoration.line({ class: `cm-live-edit-line${extra}`, attributes: { style } }).range(doc.line(lineNumber).from));
    };
    for (const { from, to } of shown.spans) {
      const start = Math.min(from, doc.length);
      const end = Math.min(to, doc.length);
      if (start === end) {
        markLine(doc.lineAt(start).number);
        continue;
      }
      ranges.push(Decoration.mark({ class: `cm-live-edit-mark${extra}`, attributes: { style } }).range(start, end));
      const last = doc.lineAt(end - 1).number;
      for (let line = doc.lineAt(start).number; line <= last; line += 1) markLine(line);
    }
    if (shown.labelAt !== null) {
      let at = Math.min(shown.labelAt, doc.length);
      // A change that ends with a newline ends on the line it changed, not at the start of the next one. A deletion is
      // bound to the character on its right and stays where it is.
      const endOfChange = (shown.change.last as { assoc?: unknown } | null)?.assoc === -1;
      if (endOfChange && at > 0 && doc.sliceString(at - 1, at) === '\n') at -= 1;
      const placement = doc.lineAt(at).to === at ? 'right' : 'below';
      ranges.push(Decoration.widget({ widget: new LabelWidget(shown.label, shown.color, placement, style, extra.trim()), side: 1 }).range(at));
    }
    return Decoration.set(ranges, true);
  }

  private clear(): void {
    this.clearTimers();
    this.shown = null;
    this.decorations = Decoration.none;
  }

  /** Where the first change is now, for revealing it; `null` while it is not resolvable. */
  firstPosition(): number | null {
    const first = this.shown?.change.spans[0];
    if (!first || this.yText.length !== this.view.state.doc.length) return null;
    const at = resolvePosition(this.yText, first.start);
    return at === null ? null : Math.min(at, this.view.state.doc.length);
  }

  destroy(): void {
    this.clearTimers();
    this.views.delete(this);
  }
}

/** Where a name tag goes: right of the line end when it fits, otherwise below, pulled left as far as it must. */
export interface LabelFit {
  placement: 'right' | 'below';
  /** The name's `left` in px from the caret line; `null` keeps the placement's own. */
  left: number | null;
}

/** Offsets the theme gives the name: right of the caret, or under it. */
const RIGHT_OFFSET = 4;
const BELOW_OFFSET = -1;

/**
 * Fits a tag whose caret line is at `at` and whose name is `width` wide into the text area `[min, max]`. On a narrow
 * screen the change often ends near the right edge, and a tag placed below from there would still run off it.
 */
export function fitLabel({ at, width, min, max, placement }: { at: number; width: number; min: number; max: number; placement: 'right' | 'below' }): LabelFit {
  if (placement === 'right' && at + RIGHT_OFFSET + width <= max) return { placement: 'right', left: null };
  const overflow = at + BELOW_OFFSET + width - max;
  if (overflow <= 0) return { placement: 'below', left: null };
  return { placement: 'below', left: Math.max(BELOW_OFFSET - overflow, min - at) };
}

interface LabelMeasure {
  label: HTMLElement;
  name: HTMLElement;
  fit: LabelFit;
}

function measureLabels(view: EditorView): LabelMeasure[] {
  const content = view.contentDOM.getBoundingClientRect();
  const max = Math.min(content.right, view.scrollDOM.getBoundingClientRect().right);
  const out: LabelMeasure[] = [];
  for (const label of view.contentDOM.querySelectorAll<HTMLElement>('.cm-live-edit-label')) {
    const name = label.querySelector<HTMLElement>('.cm-live-edit-name');
    if (!name) continue;
    // The placement the widget was built with, not one a previous measure set.
    const placement = label.dataset.initialPlacement === 'right' ? 'right' : 'below';
    const fit = fitLabel({ at: label.getBoundingClientRect().left, width: name.getBoundingClientRect().width, min: content.left, max, placement });
    out.push({ label, name, fit });
  }
  return out;
}

/** Widget DOM is not read back by the editor, so moving the tag touches nothing else. */
function placeLabels(measured: LabelMeasure[]): void {
  for (const { label, name, fit } of measured) {
    label.dataset.placement = fit.placement;
    name.style.left = fit.left === null ? '' : `${fit.left}px`;
  }
}

export function liveEditHighlight(yText: Y.Text, options: LiveEditHighlightOptions = {}): LiveEditHighlight {
  const resolved: Required<LiveEditHighlightOptions> = {
    reducedMotion: options.reducedMotion ?? defaultReducedMotion,
    now: options.now ?? Date.now,
    updatesHeld: options.updatesHeld ?? (() => false),
  };
  const views = new Set<LiveEditView>();
  const plugin = ViewPlugin.define((view) => new LiveEditView(view, yText, resolved, views), { decorations: (value) => value.decorations });
  return {
    extension: [theme, plugin],
    show(request) {
      for (const value of views) {
        value.dispatchEffect(showLiveEdit.of(request));
        if (!request.reveal) continue;
        const at = value.firstPosition();
        // Only the view moves: the selection and the caret stay where the user left them.
        if (at !== null) value.dispatchEffect(EditorView.scrollIntoView(at, { y: 'center' }));
      }
    },
  };
}

/**
 * The structure-only core transforms of the renderer, free of the api's
 * metadata types, so that the data import's destination listing walks the same
 * tree shape the renderer does.
 */
import {
  FRONTMATTER_MAX_ENTRIES,
  FRONTMATTER_MAX_KEY_CHARS,
  FRONTMATTER_MAX_RAW_BYTES,
  FRONTMATTER_MAX_VALUE_CHARS,
  stripKnownHtmlTags,
} from '@crowi/api-contract';
import { CROWI_ALERT_VARIANTS, type CrowiAlertVariant } from '@crowi/api-contract/html-sanitizer';
import type { Blockquote, Break, Heading, Html, Paragraph, PhrasingContent, Root, RootContent, Text } from 'mdast';
import type { Position } from 'unist';

export interface HeadingDeps {
  GithubSlugger: new () => { slug(text: string): string };
  mdastToString: (node: unknown) => string;
}

export interface TocEntry {
  level: number;
  text: string;
  anchorId: string;
}

export interface PhrasingParent {
  type?: string;
  children?: PhrasingContent[];
}

/**
 * Pre-order walk that mirrors the phrasing-parent shape. Skips into
 * `code` / `inlineCode` (they have no phrasing children to collect
 * from), and tracks whether we are currently inside a `link` so callers
 * can avoid double-linking.
 */
export function walkPhrasingTree(root: PhrasingParent, visit: (node: PhrasingParent, insideLink: boolean) => void): void {
  go(root, false);

  function go(node: PhrasingParent, insideLink: boolean): void {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if (!Array.isArray(node.children)) return;
    visit(node, insideLink);
    const childInsideLink = insideLink || node.type === 'link';
    for (const child of node.children) {
      go(child as PhrasingParent, childInsideLink);
    }
  }
}

/** Indent-0 `key: value` line — group 1 is the key, group 2 is the (possibly empty) value. */
const ENTRY_LINE_RE = /^([^:\s][^:]*):[ \t]*(.*)$/;

interface ScannedEntry {
  key: string;
  value: string;
}

/**
 * §D-3 scan: split into lines, start a new entry on every indent-0
 * `key: value` line, and fold every other line (indented, `- `-prefixed,
 * colon-less, or blank) into the PREVIOUS entry's value joined by a
 * single space — discarded if there is no previous entry yet. Key/value
 * whitespace is trimmed once the whole block has been walked.
 */
function scanEntries(raw: string): ScannedEntry[] {
  const entries: ScannedEntry[] = [];
  let current: ScannedEntry | null = null;

  for (const line of raw.split(/\r\n|\r|\n/)) {
    // Indent 0 = the line does not start with a space/tab. Only an
    // indent-0 line can ever start a new entry (§D-3 step 2) — but a
    // `- `-prefixed line is a continuation UNCONDITIONALLY (AC-3), even
    // at indent 0 and even when it itself contains a colon (a YAML
    // list-of-mappings line like `- name: value`): otherwise it would
    // match ENTRY_LINE_RE and spawn a spurious `- name` entry instead
    // of folding into the list's key.
    const indented = line.length > 0 && (line[0] === ' ' || line[0] === '\t');
    const isListMarker = line.startsWith('- ') || line === '-';
    const match = indented || isListMarker ? null : ENTRY_LINE_RE.exec(line);
    if (match) {
      current = { key: match[1], value: match[2] };
      entries.push(current);
      continue;
    }
    if (!current) continue; // no entry open yet — discard (§D-3 step 3)
    // "空白1個で連結する" (§D-3 step 3) is a NORMALIZED single-space join —
    // the continuation line's own indentation must not leak into the
    // joined value as extra spaces, so it is trimmed before joining.
    current.value = `${current.value} ${line.trim()}`;
  }

  return entries.map((entry) => ({ key: entry.key.trim(), value: entry.value.trim() }));
}

/** §D-3's table, applied to the TRIMMED entries — a limit violation anywhere routes the whole block to the §D-4 code-block fallback. */
function withinLimits(entries: ScannedEntry[]): boolean {
  if (entries.length === 0 || entries.length > FRONTMATTER_MAX_ENTRIES) return false;
  return entries.every((entry) => entry.key.length <= FRONTMATTER_MAX_KEY_CHARS && entry.value.length <= FRONTMATTER_MAX_VALUE_CHARS);
}

/** The shape `remark-frontmatter` (`mdast-util-frontmatter`) produces for a `['yaml']`-enabled fence — a `Literal`-like leaf carrying the raw text between the markers (delimiters and one leading/trailing EOL already stripped). */
interface YamlNode {
  type: 'yaml';
  value: string;
  position?: Position;
}

function isYamlNode(node: RootContent): node is YamlNode & RootContent {
  return node.type === 'yaml';
}

/**
 * Build the replacement node for one `yaml` node, or `null` when it
 * should be removed outright (empty raw text — §D-3 step 7).
 *
 * `position` is copied onto the replacement (mirroring
 * `image-attrs.ts`'s `crowiFigure`) so the editor preview's
 * `data-source-line` scroll-sync anchor (`page-preview.ts`'s
 * `injectSourceLineAnchors`, keyed off each top-level node's
 * `position.start.line`) still resolves for the frontmatter block —
 * `serializeMdast` strips `position` again before persistence, so this
 * has no effect on the stored shape.
 */
function replaceYamlNode(node: YamlNode): RootContent | null {
  const raw = node.value;
  if (raw === '') return null; // §D-3 step 7 — nothing to display

  if (Buffer.byteLength(raw, 'utf8') > FRONTMATTER_MAX_RAW_BYTES) {
    return codeFallback(raw, node.position);
  }

  const entries = scanEntries(raw);
  if (!withinLimits(entries)) {
    // Either zero entries were scannable (§D-3 step 3 discarded
    // everything, or step 2 never matched) or a per-entry/count limit
    // was exceeded — both fall back to the code block verbatim (§D-4).
    return codeFallback(raw, node.position);
  }

  return {
    type: 'crowiFrontmatter',
    entries,
    ...(node.position ? { position: node.position } : {}),
  } as unknown as RootContent;
}

function codeFallback(raw: string, position: Position | undefined): RootContent {
  return {
    type: 'code',
    lang: 'yaml',
    meta: null,
    value: raw,
    ...(position ? { position } : {}),
  } as unknown as RootContent;
}

/** Replaces each top-level `yaml` node with `crowiFrontmatter`, a `yaml` code block, or nothing. */
export function applyFrontmatter(tree: Root): void {
  const out: RootContent[] = [];
  for (const child of tree.children) {
    if (!isYamlNode(child)) {
      out.push(child);
      continue;
    }
    const replacement = replaceYamlNode(child);
    if (replacement) out.push(replacement);
  }
  tree.children = out;
}

export const GITHUB_ALERT_VARIANTS = CROWI_ALERT_VARIANTS;
export type { CrowiAlertVariant };

/**
 * The marker line as it appears in the RAW source, block-quote
 * decoration included. Whitespace after `>` and after the marker is
 * GitHub-compatible canonical form; the trailing `(?:\r\n|\n|\r)` is
 * what rejects `> [!NOTE] body` (same-line content) and a marker line
 * that merely ends the document.
 *
 * Anchored rather than sticky: a sticky matcher would have to carry
 * `lastIndex` across candidates, i.e. module-global mutable state in a
 * transform whose whole contract is to be request-local and pure.
 */
export const GITHUB_ALERT_MARKER_LINE_RE = new RegExp(`^>[ \\t]*\\[!(${GITHUB_ALERT_VARIANTS.join('|')})\\][ \\t]*(?:\\r\\n|\\n|\\r)`, 'i');

/**
 * The single physical source line starting at `offset`, its terminator
 * included — so the anchored matcher above sees the whole line and
 * nothing beyond it, without copying the (potentially megabyte-sized)
 * rest of the body. A `\r` alone is enough of a terminator to accept:
 * whether the line ended with `\r` or `\r\n` cannot change the verdict.
 */
function firstRawLine(body: string, offset: number): string {
  const lf = body.indexOf('\n', offset);
  const cr = body.indexOf('\r', offset);
  const end = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr);
  return end < 0 ? body.slice(offset) : body.slice(offset, end + 1);
}

/** The same marker as the PARSER left it — the leading run of the first text node, corroborating the raw-line variant. */
const MARKER_VALUE_RE: Record<CrowiAlertVariant, RegExp> = Object.fromEntries(
  GITHUB_ALERT_VARIANTS.map((variant) => [variant, new RegExp(`^\\[!${variant}\\](?:$|\\r\\n|\\n|\\r)`, 'i')]),
) as Record<CrowiAlertVariant, RegExp>;

/**
 * An `html` node that carries nothing a browser ever paints: comments
 * and doctypes only. `mdast-util-to-hast` emits these as `raw` nodes,
 * which `hast-util-to-jsx-runtime` drops — so they must not count as
 * alert body content even though the intermediate hast still has them.
 */
const COMMENT_OR_DOCTYPE_ONLY_RE = /^\s*(?:<!--[\s\S]*?-->|<!doctype[^>]*>)+\s*$/i;

/**
 * The Crowi-owned flow container. `data.hName` is fixed so any consumer
 * without a `crowiAlert` handler converts it as a standard blockquote
 * rather than falling into `mdast-util-to-hast`'s unknown-node path.
 * `position` only ever exists inside the pipeline — `serializeMdast`
 * strips it before persistence / response.
 */
interface CrowiAlertNode {
  type: 'crowiAlert';
  variant: CrowiAlertVariant;
  children: Blockquote['children'];
  data?: Blockquote['data'];
  position?: Position;
}

function isText(node: PhrasingContent | undefined): node is Text {
  return node?.type === 'text';
}

/** Phrasing content that survives to the rendered DOM (an all-whitespace text run or a comment-only `html` does not). */
function isRenderablePhrasing(node: PhrasingContent): boolean {
  if (node.type === 'text') return node.value.trim() !== '';
  if (node.type === 'html') return !COMMENT_OR_DOCTYPE_ONLY_RE.test(node.value);
  return true;
}

/**
 * Flow content that survives to the rendered DOM. `definition` and
 * `footnoteDefinition` are `ignore` handlers in `mdast-util-to-hast`'s
 * own handler contract — they contribute markup elsewhere on the page
 * (or nowhere), never inside this quote.
 */
function isRenderableFlow(node: RootContent): boolean {
  if (node.type === 'definition' || node.type === 'footnoteDefinition') return false;
  if (node.type === 'html') return !COMMENT_OR_DOCTYPE_ONLY_RE.test(node.value);
  return true;
}

/**
 * The alert replacement for one root child, or `null` to keep the node
 * exactly as it is.
 *
 * The "renderable body" rule is decided inline and entirely on mdast: a
 * quote whose only content is the marker — or the marker plus nodes
 * nothing ever paints — stays an ordinary block quote, marker text
 * included. It reads the marker length matched just above rather than
 * re-deriving it, so the marker is matched exactly once per candidate.
 */
function tryCreateGithubAlert(node: RootContent, body: string): CrowiAlertNode | null {
  if (node.type !== 'blockquote') return null;
  const [markerParagraph, ...rest] = node.children;
  if (markerParagraph?.type !== 'paragraph') return null;
  const markerText = markerParagraph.children[0];
  if (!isText(markerText)) return null;
  // Cheap reject before touching the raw body at all: every marker the
  // matchers below can accept starts with these two characters, so an
  // ordinary block quote costs one `startsWith` rather than a line slice.
  if (!markerText.value.startsWith('[!')) return null;

  const offset = node.position?.start.offset;
  if (offset === undefined) return null;
  const rawMatch = GITHUB_ALERT_MARKER_LINE_RE.exec(firstRawLine(body, offset));
  if (!rawMatch) return null;

  const variant = rawMatch[1].toLowerCase() as CrowiAlertVariant;
  const valueMatch = MARKER_VALUE_RE[variant].exec(markerText.value);
  if (!valueMatch) return null;

  const markerLength = valueMatch[0].length;
  // A marker that consumed its entire text node was written with a
  // trailing hard break, so the `break` right after it is the delimiter
  // itself rather than body content.
  const afterMarker = markerLength === markerText.value.length && markerParagraph.children[1]?.type === 'break' ? 2 : 1;
  const hasBody =
    markerText.value.slice(markerLength).trim() !== '' || markerParagraph.children.slice(afterMarker).some(isRenderablePhrasing) || rest.some(isRenderableFlow);
  if (!hasBody) return null;

  return {
    type: 'crowiAlert',
    variant,
    children: node.children,
    data: { ...node.data, hName: 'blockquote' },
    ...(node.position ? { position: node.position } : {}),
  };
}

/** Retypes marked root block quotes into `crowiAlert`, judging the marker against the raw `body`. */
export function applyGithubAlerts(tree: Root, body: string): void {
  tree.children = tree.children.map((child) => (tryCreateGithubAlert(child, body) as RootContent | null) ?? child);
}

/**
 * True iff a string carries at least one character github-slugger keeps in a
 * slug: a Unicode letter / number (CJK included), or `_` / `-` (preserved
 * verbatim). A heading whose slug source matches NONE of these (emoji- or
 * symbol-only, e.g. `🎉` / `#$%`) slugs to `''`, so we substitute a synthetic
 * `'section'` input rather than stamp an empty anchor.
 */
const HAS_SLUGGABLE_CHARS = /[\p{L}\p{N}_-]/u;

/**
 * Extracts a flat TOC from the heading nodes and stamps each heading with a
 * stable `data.hProperties.id` matching its anchor id. The TOC label keeps the
 * RAW heading text (inline HTML included); the anchor id is slugged from the
 * text with known HTML tags stripped. `github-slugger` handles dedup and CJK,
 * and is called exactly once per heading.
 */
export function applyHeadings(tree: Root, deps: HeadingDeps, sink: { toc: TocEntry[] }): void {
  const slugger = new deps.GithubSlugger();
  walk(tree);

  function walk(node: { type?: string; children?: unknown[] }): void {
    if (node.type === 'heading') {
      const heading = node as Heading;
      // `mdast-util-to-string` defaults to `includeHtml: true`, so raw inline
      // markup inside a heading (e.g. `### <font color="…">Workspace</font>`)
      // is present in `raw`. We keep that RAW text as the stored TOC label —
      // the web strips known HTML tags out at display time — but slug the
      // anchor id from the STRIPPED text so the in-page hash is clean and
      // matches the heading DOM id (`id == href`).
      const raw = deps.mdastToString(heading).trim();
      if (raw.length === 0) return;
      const stripped = stripKnownHtmlTags(raw).trim();
      // Text the anchor id is slugged from: the STRIPPED heading text when it
      // has visible content, else the RAW text — an HTML-only heading
      // (`### <br>`) strips to `''` but `<br>` still slugs to `br`, so the
      // body heading is never given an empty id (the TOC entry is dropped
      // below — no visible label to address).
      const slugSource = stripped.length > 0 ? stripped : raw;
      // A symbol/emoji-only heading (`## 🎉`) has NO slug-able characters, so
      // `github-slugger.slug()` would return `''` → `id=""` / `href="#"`, a
      // broken in-page jump. Feed the slugger a stable synthetic `'section'`
      // input instead so it returns a non-empty id AND still dedups multiple
      // such headings on the page (`section`, `section-1`, …). The synthetic
      // is chosen as the INPUT (not a post-hoc fallback) so the slugger never
      // registers an empty string — which would otherwise make the next
      // empty-slug heading dedup to `-1` rather than `section-1`.
      // `HAS_SLUGGABLE_CHARS` keeps `_` / `-` (which github-slugger preserves)
      // out of the synthetic branch so non-emoji headings are untouched.
      const anchorId = slugger.slug(HAS_SLUGGABLE_CHARS.test(slugSource) ? slugSource : 'section');

      // Stamp the heading so any downstream SSR renderer (Phase 3)
      // can use the same id without re-running a slugger.
      const data = (heading.data ?? (heading.data = {})) as { hProperties?: Record<string, unknown> };
      data.hProperties = { ...(data.hProperties ?? {}), id: anchorId };

      // Push a TOC entry only when there is a visible (post-strip) label.
      // A heading that is only an *unknown* tag-like token (`### <int>`)
      // keeps `<int>` as its label and is kept; an HTML-only heading
      // (`### <br>`) collapses to nothing visible and is dropped.
      if (stripped.length > 0) {
        const entry: TocEntry = {
          level: heading.depth,
          text: raw,
          anchorId,
        };
        sink.toc.push(entry);
      }
      return;
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child as { type?: string; children?: unknown[] });
    }
  }
}

/**
 * D-2 — an attribute-less `<br>` in any spelling CommonMark accepts,
 * ASCII tag-name case-insensitive. CommonMark's open-tag grammar is
 * `<` tagname attributes* whitespace? `/`? `>`, so the whitespace run
 * before the optional slash is unbounded and may contain tabs and
 * newlines: `<br>` / `<br >` / `<br/>` / `<br />` / `<br\t/>` all mean
 * exactly the same line break and a reader cannot tell them apart.
 * Accepting only some of them would leave the rest as a placeholder on
 * non-web clients for no reason a user could name.
 *
 * The class is `[ \t\r\n]`, not `\s`. Measured against remark-parse, those
 * four are the only characters it will carry inside the tag: VT, FF, NBSP,
 * U+2000 and the BOM all make it emit plain text instead, and `\s` would
 * match them — letting a plugin-injected `<br\u00a0>` normalize to a break
 * that no Markdown source can produce.
 *
 * There is deliberately no whitespace class after the slash either: that
 * position is outside the grammar, so `remark-parse` emits `<br/ >` as plain
 * text rather than an `html` node (measured, not inferred). Matching either
 * would claim a shape the parser never hands us.
 *
 * Anchored (`^`/`$`) against the WHOLE `html` node value, so any other
 * text in the same node — leading/trailing content, an attribute, a
 * second tag — disqualifies it. Partial replacement is out of scope:
 * splitting one `html` node into several raises a new position/data-
 * attribution question this feature does not take on.
 */
export const BARE_HTML_BREAK_RE = /^<br[ \t\r\n]*\/?>$/i;

/**
 * D-3 — the block-level phrasing containers a contamination check is
 * scoped to. None of these ever nests inside another (a paragraph is
 * never inside a heading or a table cell, a table cell is never inside
 * a paragraph, …), so the outer walk below can never re-enter
 * `normalizeUnit` on a subtree it already covered.
 */
export const PHRASING_UNIT_TYPES: ReadonlySet<string> = new Set(['paragraph', 'heading', 'tableCell']);

/**
 * D-4 — the registry `childModel: 'phrasing'` parent types, minus
 * `crowiFigure`. A bare `<br>` is replaced only when its DIRECT parent's
 * type is one of these; flow position (`root` / `blockquote` / `listItem`
 * directly) and any unrecognised (e.g. plugin-injected) parent keep the
 * `html` node untouched.
 *
 * `crowiFigure` is excluded because it cannot contain one: `image-attrs`
 * builds it with a single image child, and its standalone predicate
 * requires every non-image sibling to be whitespace-only text, so a
 * paragraph holding an `html` node never becomes a figure. Listing it
 * would be dead scope. The api's test derives the rest from the registry,
 * so a newly added phrasing type fails rather than silently losing
 * normalization.
 */
export const BREAK_PARENT_TYPES: ReadonlySet<string> = new Set(['paragraph', 'heading', 'emphasis', 'strong', 'delete', 'link', 'linkReference', 'tableCell']);

function isBareBreakHtml(node: Html): boolean {
  return typeof node.value === 'string' && BARE_HTML_BREAK_RE.test(node.value);
}

function toBreakNode(html: Html): Break {
  return html.position !== undefined ? { type: 'break', position: html.position } : { type: 'break' };
}

/**
 * Pass 1 (D-3) — true iff some `html` node anywhere in `unit`'s phrasing
 * subtree is NOT a bare `<br>`. A single such node (an attribute, another
 * tag, mixed text, a value holding more than one tag…) contaminates the
 * WHOLE unit, so pass 2 must not touch anything in it — this is what
 * keeps a space-preserving wrapper like
 * `<span style="white-space:pre">x<br>y</span>` untouched even though
 * its own `<br>` is otherwise bare.
 *
 * Walks the entire subtree unconditionally rather than short-circuiting
 * on the first contamination — `walkPhrasingTree` has no early-exit —
 * which keeps this a single, simple pass at the cost of not stopping
 * early on the (rare) contaminated case; the transform's O(N) bound
 * counts this as one of the "at most 2 passes per unit".
 */
function hasNonBareHtml(unit: PhrasingParent): boolean {
  let found = false;
  walkPhrasingTree(unit, (node) => {
    for (const child of node.children ?? []) {
      if (child.type === 'html' && !isBareBreakHtml(child)) found = true;
    }
  });
  return found;
}

/**
 * Pass 2 (D-4) — replace every `html` child of an allow-listed parent
 * with a `break` node, in place. Does not re-check `value` — pass 1
 * already proved every `html` node in this unit's subtree is a bare
 * `<br>`, so any `html` found here qualifies by construction.
 */
function replaceBareBreaks(unit: PhrasingParent): void {
  walkPhrasingTree(unit, (node) => {
    if (node.type === undefined || !BREAK_PARENT_TYPES.has(node.type)) return;
    const children = node.children;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.type === 'html') children[i] = toBreakNode(child);
    }
  });
}

function normalizeUnit(unit: PhrasingParent): void {
  if (hasNonBareHtml(unit)) return;
  replaceBareBreaks(unit);
}

/**
 * Turns phrasing `html("<br>")` nodes into canonical `break` nodes, inside
 * `paragraph` / `heading` / `tableCell` units that hold no other raw HTML.
 */
export function applyNormalizeHtmlBreaks(tree: Root): void {
  walkPhrasingTree(tree as PhrasingParent, (node) => {
    if (node.type !== undefined && PHRASING_UNIT_TYPES.has(node.type)) normalizeUnit(node);
  });
}

/**
 * Options passed to `remark-emoji`. Baked in — Crowi does not expose
 * these as admin-configurable:
 *   - `accessible: true` wraps the emoji in `<span role="img" aria-label="smile">`,
 *     for screen-reader UX.
 *   - `emoticon: false` skips the legacy ASCII (`:)`, `:D`) → emoji
 *     pass — Crowi authors tend to type Unicode directly when they
 *     want a smiley, and turning emoticon on can swallow code-like
 *     punctuation patterns.
 *   - `padSpaceAfter: false` keeps tight inline rendering (`hi :smile:!`
 *     stays `hi 😀!`, not `hi 😀 !`).
 */
const REMARK_EMOJI_OPTIONS = {
  accessible: true,
  emoticon: false,
  padSpaceAfter: false,
} as const;

/** Shape of `remark-emoji`'s default export, as `PipelineEsmDeps` resolves it via jiti. */
export type RemarkEmojiFn = (...args: unknown[]) => (...inner: unknown[]) => void;

/**
 * Build the unified-plugin factory `pipeline.ts` hands to
 * `processor.use(...)`, bound to an already-resolved `remark-emoji`
 * (`deps.remarkEmoji`, per-`Renderer`-instance — see the module doc
 * comment of the api's `renderer/core/emoji.ts`). unified's `.use(plugin, opts)` calls
 * `plugin.call(processor, opts)`, so the returned function must be
 * invoked with the unified processor as `this`. We pass the loaded
 * `remark-emoji` reference through with our baked-in options instead
 * of whatever the caller passed (the pipeline always passes
 * `PipelineMetadata`, which this transform has no use for) —
 * `.apply()` preserves the `this` binding so remark-emoji's internal
 * `this.parser` access works.
 */
export function makeEmojiUnifiedPlugin(remarkEmoji: RemarkEmojiFn): (this: unknown, _passedOptions?: unknown) => unknown {
  return function emojiUnifiedPlugin(this: unknown, _passedOptions?: unknown): unknown {
    return (remarkEmoji as (...args: unknown[]) => unknown).apply(this, [REMARK_EMOJI_OPTIONS]);
  };
}

/**
 * Match a v1-style ATX heading missing the spec-required space after
 * the hashes: `##hoge`, `###bar`, etc. Up to six hashes (heading depth
 * range), then a *non*-whitespace, *non*-hash character, then the rest
 * of the line. The negative lookahead `(?!\s|#)` blocks two false
 * positives:
 *
 *   - `## hoge`     — already a proper heading (whitespace right after hashes)
 *   - `#######hoge` — 7+ hashes, which CommonMark explicitly excludes
 *                    from heading depth (the 7th `#` would be matched
 *                    here as the "next char" and the lookahead refuses)
 *
 * Anchored to start-of-string because we only run this regex against
 * the very first character of a paragraph's first text child — never
 * mid-line. The trailing `(?:\n|$)` consumes the line terminator so
 * the rest of the paragraph (if any) survives as a follow-up node.
 */
const V1_HEADING_RE = /^(#{1,6})(?!\s|#)([^\n]+?)(?:\n|$)/;

/**
 * `paragraph` → `heading` rewrite for the v1 "no space after hashes"
 * habit. Returns `null` when the paragraph doesn't start with such a
 * v1 heading; returns an array of replacement mdast nodes otherwise
 * (always at least one `heading`, optionally followed by one
 * `paragraph` for the leftover content).
 *
 * Examples (using `||` to show what becomes which output node):
 *
 *   "##hoge"               → heading[depth=2, "hoge"]
 *   "##hoge\nbar"          → heading[depth=2, "hoge"] || paragraph["bar"]
 *   "###foo\n\nbar"        → only the first paragraph is touched
 *                            (mdast already split at `\n\n`); we see
 *                            `paragraph[text("###foo")]` and emit
 *                            `heading[depth=3, "foo"]`.
 *
 * Stops at the first newline by design — multi-line `##hoge\nbaz` is
 * (under v1 semantics) a heading line followed by a body line, so we
 * preserve that intent rather than treating the whole text node as a
 * single heading.
 */
function v1HeadingReplacement(paragraph: Paragraph): Array<Heading | Paragraph> | null {
  const first = paragraph.children[0];
  if (!first || first.type !== 'text') return null;
  const match = V1_HEADING_RE.exec(first.value);
  if (!match) return null;

  const hashes = match[1];
  const headingText = match[2];
  const consumed = match[0].length;
  const restValue = first.value.slice(consumed);

  const heading: Heading = {
    type: 'heading',
    depth: hashes.length as Heading['depth'],
    children: [{ type: 'text', value: headingText }],
  };

  // Rebuild the remainder of the original paragraph. If the regex
  // consumed a trailing `\n` and the next sibling is a `break` (which
  // remark-breaks injects when running before this plugin), drop that
  // leading break — otherwise the follow-up paragraph would start with
  // a spurious `<br>` before its first line of real text.
  const restChildren: PhrasingContent[] = [];
  if (restValue.length > 0) {
    restChildren.push({ type: 'text', value: restValue });
  }
  for (let i = 1; i < paragraph.children.length; i++) {
    const child = paragraph.children[i];
    if (restChildren.length === 0 && child.type === 'break') continue;
    restChildren.push(child);
  }

  if (restChildren.length === 0) return [heading];
  return [heading, { type: 'paragraph', children: restChildren }];
}

/**
 * unified transform plugin: walk the root's top-level children and
 * rewrite v1-style "##heading" paragraphs into real `heading` nodes.
 *
 * Scope is intentionally top-level only. v1's quirk shows up at the
 * top of a page body where users wrote section headers; headings
 * nested inside list items or block quotes are uncommon in legacy
 * Crowi content and we don't want to surprise authors who deliberately
 * write `##` inside a quote block as literal text.
 *
 * Limitation: rewritten headings do *not* appear in the page's TOC
 * and do *not* get slug-derived anchor IDs. The core `headings`
 * transform runs before this plugin (registry transforms always
 * follow the core 4), so by the time we create new heading nodes the
 * TOC is already built. The crowi-legacy plugin's README documents this — the recommended
 * long-term path is to clean up the source to `## hoge`. We accept
 * the limitation because adding heading-slug computation here would
 * duplicate the core plugin's logic and is overkill for a migration
 * compatibility shim.
 */
export const remarkFixV1Headings = () => (tree: Root) => {
  const next: Root['children'] = [];
  for (const node of tree.children) {
    if (node.type !== 'paragraph') {
      next.push(node);
      continue;
    }
    const replacement = v1HeadingReplacement(node as Paragraph);
    if (replacement) {
      next.push(...replacement);
    } else {
      next.push(node);
    }
  }
  tree.children = next;
};

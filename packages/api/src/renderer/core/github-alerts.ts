import { applyGithubAlerts } from '@crowi/import-contract';
import type { Root } from 'mdast';
import type { UnifiedTransformPlugin } from './headings';

/**
 * Core renderer transform — retypes a document-root block quote whose
 * FIRST PHYSICAL SOURCE LINE is a GitHub Alerts marker (`> [!NOTE]` …)
 * into a Crowi-owned `crowiAlert` flow container.
 *
 * Marker recognition is deliberately anchored on the RAW `body`, not on
 * the parsed `text.value`: the parser normalises away exactly the
 * distinctions that decide whether an author wrote a marker or wrote
 * text that merely looks like one. `\[!NOTE]` and `&#91;!NOTE]` both
 * de-escape to the literal value `[!NOTE]`, and a hard-break marker line
 * (`> [!NOTE]··`) drops its trailing spaces — so a value-only check
 * would promote inputs GitHub itself leaves as an ordinary quote. The
 * raw line is therefore the authority and `text.value` only corroborates
 * the variant token.
 *
 * The subtree is left COMPLETELY untouched: the marker `text`, the line
 * delimiter (which `remarkBreaks` later turns into a `break`) and the
 * paragraph all survive into the stored AST. That is what lets every
 * consumer that does not know `crowiAlert` — the `X-Crowi-Ast-Version: 1`
 * projection (`sanitize-ast.ts`), a web bundle deployed before this
 * feature (via the fixed `data.hName: 'blockquote'` hint
 * `mdast-util-to-hast` honours) — keep showing exactly today's literal
 * block quote. Only the new web handler skips the marker at RENDER time.
 *
 * Keeping the children identical also preserves the raw-source
 * invariants the later core transforms rely on: `raw-space-links.ts`
 * re-slices the run's `body` by each text node's `position` and
 * correlates matches by ordinal, so a rewritten/split marker text node
 * would desync it.
 *
 * Known accepted limitation: because this runs in the core phase, a
 * plugin that registers `addNodeRenderer('blockquote', …)` or walks
 * `blockquote` in its own unified transform no longer sees an alerted
 * quote (dispatch matches the FINAL `node.type`). No bundled plugin
 * targets `blockquote` today. If one ever does, the fix is to record the
 * raw-line decision here and retype after `runNodeRenderers` instead of
 * introducing that two-phase complexity now.
 */

/**
 * Factory bound to the run's raw `body` (the recognition authority
 * above). Slots into `buildCorePlugins` right after
 * `makeFrontmatterPlugin` and BEFORE everything else: the raw-line check
 * is only sound while every `position` still describes the pristine
 * source, which no external plugin transform can be assumed to maintain,
 * and the marker delimiter must still be a line ending rather than the
 * `break` node `remarkBreaks` makes of it later.
 *
 * Only DIRECT `Root.children` are considered: a marker inside a list
 * item, an ordinary quote or another alert stays literal text.
 */
export const makeGithubAlertsPlugin =
  (body: string): UnifiedTransformPlugin =>
  (_metadata) =>
  (tree: Root) =>
    applyGithubAlerts(tree, body);

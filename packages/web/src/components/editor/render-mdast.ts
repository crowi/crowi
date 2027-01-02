'use client';

import {
  type HtmlIframeOrigins,
  type HtmlSanitizationPolicy,
  renderMdastToHast,
  type SanitizeWebHastResult,
  sanitizeWebHast,
  validateWebRenderInput,
} from '@crowi/api-contract/html-sanitizer';
import type { Root as HastRoot } from 'hast';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import type { ReactNode } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { ATTACHMENT_MEDIA_ELEMENT, markAttachmentMediaTags } from './attachment-media-tag';
import type { ChangeViewRenderer } from './change-view-nodes';
import { CrowiAlert } from './crowi-alert';
import { createArtifactKeeper, EMBEDDED_ARTIFACT_PARAGRAPH, markEmbeddedArtifactParagraphs } from './embedded-artifact-paragraph';

export { escapeUnknownRawHtml, type HastLike, wrapSections } from '@crowi/api-contract/html-sanitizer';

export interface RenderMdastOptions {
  /**
   * Toggle the `wrapSections` pass + `<section>` component override.
   * The show page (`page-body.tsx`) wants the wrap so its URL hash
   * highlight can climb to the section element; the editor preview
   * never reads the URL hash, so it leaves the tree unwrapped to keep
   * the produced React tree closer to plain mdast.
   */
  sectionWrap?: boolean;
  /**
   * Components map passed to `toJsxRuntime`. Both the show page and
   * the preview want the same prose-styling overrides (h1..h6, table,
   * code, blockquote, etc.). The show page additionally injects a
   * `section` override (URL-hash highlight); the preview omits it.
   */
  components: Parameters<typeof toJsxRuntime>[1]['components'];
  /** HTML policy. Omitted means strict, which is also what any other value selects. */
  policy?: HtmlSanitizationPolicy;
  /** Origins an iframe may not target; without it the relaxed policy rejects every iframe. */
  iframeOrigins?: HtmlIframeOrigins;
  /**
   * Renders the feed reader's change view. Taken as a value so that only the screen that shows it loads its code.
   * The render fails when author HTML broke the change marks.
   */
  changeView?: ChangeViewRenderer;
}

export type RenderMdastResult =
  | { status: 'ok'; node: ReactNode }
  | { status: 'missing' }
  | { status: 'failed'; reason: NonNullable<SanitizeWebHastResult['failure']> };

function createSlotNonce(): string | undefined {
  const webCrypto = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (!webCrypto?.getRandomValues) return undefined;
  const bytes = webCrypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Convert a server-emitted mdast tree to a React node: `toHast`, then the
 * shared strict sanitizer (the single enforcement point for author HTML, used
 * by the show page, history view and editor preview alike), then
 * `toJsxRuntime`. A failure is reported, never papered over with the
 * unsanitized tree.
 */
export function renderMdastToReactResult(renderedAst: unknown, options: RenderMdastOptions): RenderMdastResult {
  if (!renderedAst) return { status: 'missing' };
  const invalid = validateWebRenderInput(renderedAst);
  if (invalid) return { status: 'failed', reason: invalid };

  let changeRun: ReturnType<ChangeViewRenderer['begin']> | undefined;
  if (options.changeView) {
    const markerNonce = createSlotNonce();
    if (!markerNonce) return { status: 'failed', reason: 'invalid-input' };
    changeRun = options.changeView.begin(markerNonce);
  }
  let hast: ReturnType<typeof renderMdastToHast>;
  try {
    hast = renderMdastToHast(renderedAst, { handlers: changeRun?.handlers, sectionWrap: options.sectionWrap });
  } catch {
    return { status: 'failed', reason: 'parse-failed' };
  }
  if (!hast) return { status: 'missing' };

  const slotNonce = createSlotNonce();
  if (!slotNonce) return { status: 'failed', reason: 'invalid-input' };
  const sanitized = sanitizeWebHast(hast as HastRoot, { policy: options.policy ?? 'strict', slotNonce, iframeOrigins: options.iframeOrigins });
  if (sanitized.failure) return { status: 'failed', reason: sanitized.failure };
  if (changeRun && !changeRun.markNodes(sanitized.tree)) return { status: 'failed', reason: 'parse-failed' };
  // Only for a caller that renders the name; otherwise it would end up in the DOM.
  const artifactComponent = (options.components as Record<string, unknown> | undefined)?.[EMBEDDED_ARTIFACT_PARAGRAPH];
  if (artifactComponent) markEmbeddedArtifactParagraphs(sanitized.tree);
  if ((options.components as Record<string, unknown> | undefined)?.[ATTACHMENT_MEDIA_ELEMENT]) markAttachmentMediaTags(sanitized.tree);
  const keepArtifacts = createArtifactKeeper(artifactComponent);

  try {
    const node = toJsxRuntime(sanitized.tree, {
      Fragment,
      jsx: keepArtifacts(jsx as Parameters<typeof keepArtifacts>[0]),
      jsxs: keepArtifacts(jsxs as Parameters<typeof keepArtifacts>[0]),
      // The GitHub Alerts adapter is composed AFTER the caller's map on
      // purpose: the callout DOM is this module's own contract (the page
      // view and the editor preview must not be able to drift apart on
      // it), and no caller overrides `aside` today.
      components: { ...options.components, aside: CrowiAlert },
      // `passNode: false` — otherwise every component receives a `node`
      // prop that React stringifies onto the DOM. data-* attrs still
      // flow through via the rest props bag.
      passNode: false,
    });
    return { status: 'ok', node };
  } catch {
    return { status: 'failed', reason: 'parse-failed' };
  }
}

/** Compatibility wrapper: the node on success, `null` for a missing or failed render. */
export function renderMdastToReactNode(renderedAst: unknown, options: RenderMdastOptions): ReactNode {
  const result = renderMdastToReactResult(renderedAst, options);
  return result.status === 'ok' ? result.node : null;
}

'use client';

import { extractAttachmentId } from '@crowi/api-contract';
import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { isPlainPrimaryClick } from '@/lib/is-plain-primary-click';
import { InlineAttachmentModal } from './inline-attachment-modal';

export { extractAttachmentId };

interface InlineAttachmentContextValue {
  /** Open the shared modal on the given attachment id. */
  openAttachment: (id: string) => void;
}

const InlineAttachmentContext = createContext<InlineAttachmentContextValue | null>(null);

/**
 * Provides a single, shared attachment-detail modal for an entire page body.
 *
 * Each `/api/attachments/<id>` reference in the body renders an
 * `InlineAttachmentLink`, but they all drive ONE modal instance held here —
 * keeping the open attachment id in this provider's state rather than
 * per-link state. Wrap the rendered page body in this provider.
 */
export function InlineAttachmentProvider({ children }: { children: React.ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(null);

  const openAttachment = useCallback((id: string) => setOpenId(id), []);
  const value = useMemo<InlineAttachmentContextValue>(() => ({ openAttachment }), [openAttachment]);

  return (
    <InlineAttachmentContext.Provider value={value}>
      {children}
      <InlineAttachmentModal
        attachmentId={openId}
        open={openId !== null}
        onOpenChange={(o) => {
          if (!o) setOpenId(null);
        }}
      />
    </InlineAttachmentContext.Provider>
  );
}

interface InlineAttachmentLinkProps {
  attachmentId: string;
  /** Render mode: a text link (`[]()`) or an embedded image (`![]()`). */
  variant: 'link' | 'image';
  href: string;
  className?: string;
  children?: React.ReactNode;
  /** `image` variant only. */
  alt?: string;
  /**
   * `link` variant: the author's style, applied to the `<a>`.
   * `image` variant: RFC-0015 image display attributes — the
   * caller's already-re-validated width/height style (from
   * `getImageDisplayStyle`, `@/components/editor/image-display`).
   * MERGED (not replaced) with this component's own
   * `{ cursor: 'zoom-in' }` so both survive together (§D11 merge
   * contract — the click-to-open affordance is page-view-only and
   * must never be dropped by a display-attribute image).
   */
  style?: React.CSSProperties;
}

/**
 * In-body attachment reference. Left-click opens the shared detail modal
 * instead of full-page-navigating to the raw file (which truncates the
 * page's streaming-SSR response and breaks Back/Forward restore).
 *
 * - `link` variant: keeps the original link text; renders an `<a>` whose
 *   `href` still points at the raw file (so middle-click / "open in new tab"
 *   / right-click-copy keep working) but whose left-click is intercepted.
 * - `image` variant: keeps showing the image; left-click opens the modal.
 *   Right-click (save image, copy, …) is never intercepted — only a plain
 *   primary-button click with no modifier keys opens the modal.
 *
 * Outside an `InlineAttachmentProvider` it degrades to the plain element.
 */
export function InlineAttachmentLink({ attachmentId, variant, href, className, children, alt, style }: InlineAttachmentLinkProps) {
  const ctx = useContext(InlineAttachmentContext);

  const handleClick = useCallback(
    (event: React.MouseEvent) => {
      if (!ctx || !isPlainPrimaryClick(event)) return;
      event.preventDefault();
      ctx.openAttachment(attachmentId);
    },
    [ctx, attachmentId],
  );

  if (variant === 'image') {
    return (
      // biome-ignore lint/performance/noImgElement: rich-text rendered as plain markdown
      // biome-ignore lint/a11y/noStaticElementInteractions: image embed opens the modal on click
      // biome-ignore lint/a11y/useKeyWithClickEvents: parity with the page-body link below
      <img
        src={href}
        alt={alt || ''}
        className={className}
        loading="lazy"
        onClick={handleClick}
        // Pointer affordance hints the click-to-open behaviour, merged
        // with the caller's re-validated width/height (§D11 merge
        // contract — `cursor: zoom-in` must survive alongside display
        // attributes, never be replaced by them).
        style={{ cursor: 'zoom-in', ...style }}
      />
    );
  }

  return (
    // The href stays the raw-file URL so middle-click / "open in new tab"
    // still reach the file; only a plain left-click is intercepted.
    <a href={href} className={className} style={style} onClick={handleClick}>
      {children}
    </a>
  );
}

'use client';

/**
 * `@[audio](url)` / `@[video](url)` in a page body (recognised by `attachment-media-tag.ts`).
 *
 * Every element here is a `span` or phrasing content: the embed can sit inside a paragraph or a table cell.
 */
import { type AttachmentMediaKind, attachmentMediaKind } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { createElement, useRef } from 'react';
import { AttachmentMediaPlayer } from '@/components/page-view/attachment-media-player';
import { InlineAttachmentLink } from '@/components/page-view/inline-attachment-link';
import { BODY_LINK_CLASSNAME } from '@/lib/body-link-classname';
import { getFileTypeIcon } from '@/lib/file-type-icon';
import { useAttachment } from '@/lib/use-attachments';
import { useNearViewport } from '@/lib/use-near-viewport';
import { cn } from '@/lib/utils';

interface AttachmentMediaProps {
  mediaKind: AttachmentMediaKind;
  attachmentId: string;
  href: string;
}

const kindName = (kind: AttachmentMediaKind) => (kind === 'video' ? m['page.attachment_media_video']() : m['page.attachment_media_audio']());

/** Audio puts the name and the player on one line, wrapping when narrow; video puts the name above the picture. */
const layoutClassName = (kind: AttachmentMediaKind) => cn('my-2 flex min-w-0 gap-x-3 gap-y-1', kind === 'video' ? 'flex-col' : 'flex-wrap items-center');

const AUDIO_SIZE = 'h-[54px] w-80 max-w-full';
const VIDEO_SIZE = 'block max-h-[70vh] w-full aspect-[auto_16/9]';

/** Video stacks in a column, where a stretched link would make the blank space beside the name clickable. */
const nameClassName = (kind: AttachmentMediaKind) => cn('block min-w-0 max-w-full truncate', kind === 'video' && 'self-start');

const unavailableMessage = () => <span className="text-sm text-muted-foreground">{m['page.attachment_detail_preview_unavailable']()}</span>;

/** The player for one body embed. Nothing is requested until it comes near the viewport. */
export function AttachmentMediaEmbed({ mediaKind, attachmentId, href }: AttachmentMediaProps) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(containerRef);
  const { data: attachment, isError } = useAttachment(near ? attachmentId : undefined);

  // The real format wins over what the markdown says.
  const actualKind = attachment ? attachmentMediaKind(attachment.fileFormat) : null;
  const kind = actualKind ?? mediaKind;
  const name = attachment ? attachment.originalName || attachment.fileName : '';

  const renderContent = () => {
    if (attachment) {
      const link = (
        <InlineAttachmentLink attachmentId={attachmentId} variant="link" href={href} className={cn(nameClassName(kind), BODY_LINK_CLASSNAME)}>
          <span title={name}>{name}</span>
        </InlineAttachmentLink>
      );
      if (!actualKind) {
        return (
          <>
            {link}
            {unavailableMessage()}
          </>
        );
      }
      return (
        <>
          {link}
          <AttachmentMediaPlayer
            key={`${attachmentId}:${attachment.originalUrl}`}
            kind={actualKind}
            src={attachment.originalUrl}
            name={name}
            className={actualKind === 'video' ? VIDEO_SIZE : AUDIO_SIZE}
            fallback={unavailableMessage()}
          />
        </>
      );
    }
    if (isError) {
      return (
        <>
          <a href={href} className={cn(nameClassName(mediaKind), BODY_LINK_CLASSNAME)}>
            {kindName(mediaKind)}
          </a>
          {unavailableMessage()}
        </>
      );
    }
    return (
      <>
        <span className="text-sm text-muted-foreground">{kindName(mediaKind)}</span>
        <span className={mediaKind === 'video' ? VIDEO_SIZE : AUDIO_SIZE} />
      </>
    );
  };

  return (
    <span ref={containerRef} className={layoutClassName(kind)} data-testid="attachment-media">
      {renderContent()}
    </span>
  );
}

/** The embed as a link, for content whose embeds are off. */
export function AttachmentMediaLink({ mediaKind, attachmentId, href }: AttachmentMediaProps) {
  return (
    <InlineAttachmentLink attachmentId={attachmentId} variant="link" href={href} className={BODY_LINK_CLASSNAME}>
      {kindName(mediaKind)}
    </InlineAttachmentLink>
  );
}

/** The editor preview's stand-in: the file name and a note, never a player. */
export function AttachmentMediaPreviewLabel({ mediaKind, attachmentId }: Omit<AttachmentMediaProps, 'href'>) {
  const { data: attachment } = useAttachment(attachmentId);
  const name = attachment ? attachment.originalName || attachment.fileName : kindName(mediaKind);
  const mime = attachment?.fileFormat ?? `${mediaKind}/`;
  return (
    <span className="my-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm" data-testid="attachment-media-preview">
      <span className="flex min-w-0 max-w-full items-center gap-2">
        {createElement(getFileTypeIcon(mime, name), { className: 'h-4 w-4 shrink-0', 'aria-hidden': 'true' })}
        <span className="truncate" title={name}>
          {name}
        </span>
      </span>
      <span className="text-muted-foreground">{m['edit.attachment_media_preview_pending']()}</span>
    </span>
  );
}

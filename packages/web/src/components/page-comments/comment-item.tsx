'use client';

import type { Comment } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Loader2, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { Fragment } from 'react';
import { Button } from '@/components/ui/button';
import { UserAvatar } from '@/components/user-avatar';
import { canonicalizeLegacyAttachmentUrl } from '@/lib/attachment-url';
import { BODY_LINK_CLASSNAME } from '@/lib/body-link-classname';
import { formatDistanceToNow } from '@/lib/date-utils';
import { toInternalHref } from '@/lib/internal-href';
import { displayUserName } from '@/lib/page-display-user';
import { splitUrls } from '@/lib/split-urls';

interface CommentItemProps {
  comment: Comment;
  canDelete: boolean;
  isDeleting?: boolean;
  onDelete?: (commentId: string) => void;
  /**
   * feature-live-page-comment-sync — true while this comment is in its
   * transient new-comment highlight window (another user just posted it
   * and the reader's list live-appended it). Applies the amber
   * `.comment-item.is-new` background that fades out on removal.
   */
  isNew?: boolean;
}

/**
 * Renders a single comment with creator avatar, name, time and body.
 * Body is rendered as plain text with newlines preserved and `http(s)` URLs
 * linked; Markdown is intentionally not rendered.
 */
export function CommentItem({ comment, canDelete, isDeleting, onDelete, isNew }: CommentItemProps) {
  const creator = typeof comment.creator === 'object' && comment.creator ? comment.creator : null;

  return (
    <div className={`comment-item flex gap-3 py-3${isNew ? ' is-new' : ''}`}>
      <div className="flex-shrink-0 pt-0.5">
        {creator ? <UserAvatar user={creator} size="sm" /> : <div className="h-6 w-6 rounded-full bg-muted" aria-hidden />}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm">
            <span className="font-medium">{creator ? displayUserName(creator, m['page_comments.unknown_user']()) : m['page_comments.unknown_user']()}</span>
            <span className="text-muted-foreground text-xs">{formatDistanceToNow(comment.createdAt)}</span>
          </div>
          {canDelete && onDelete && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => onDelete(comment._id)}
              disabled={isDeleting}
              aria-label={m['page_comments.delete_aria']()}
            >
              {isDeleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            </Button>
          )}
        </div>
        <div className="mt-1 text-sm whitespace-pre-wrap break-words">
          <CommentBody text={comment.comment} />
        </div>
      </div>
    </div>
  );
}

/** Files the api serves, which the page router cannot open. */
const FILE_PATH = /^\/(?:api|files)\//;

/** Opens links the way a page body does: this wiki's pages in the same tab, anything else in a new one. */
function CommentBody({ text }: { text: string }) {
  let offset = 0;
  return splitUrls(text).map((segment) => {
    const key = offset;
    offset += segment.text.length;
    if (!segment.isUrl) return <Fragment key={key}>{segment.text}</Fragment>;
    const internalHref = toInternalHref(segment.text);
    if (internalHref && !FILE_PATH.test(internalHref)) {
      return (
        <Link key={key} href={internalHref} className={BODY_LINK_CLASSNAME}>
          {segment.text}
        </Link>
      );
    }
    return (
      <a key={key} href={canonicalizeLegacyAttachmentUrl(segment.text)} target="_blank" rel="noopener noreferrer" className={BODY_LINK_CLASSNAME}>
        {segment.text}
      </a>
    );
  });
}

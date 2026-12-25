'use client';

import { Pencil } from 'lucide-react';
import { useState } from 'react';
import type { PresenceViewer } from '@crowi/api-contract';
import { UserAvatar } from '@/components/user-avatar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { hasOtherViewers, type UsePresenceResult } from '@/lib/use-presence';
import { cn } from '@/lib/utils';
import * as m from '@paraglide/messages.js';

/**
 * RFC-0005 §"Live presence row" — the avatar strip of the desktop compact
 * (sticky) header, showing who is *currently* viewing the page.
 *
 *   - up to {@link MAX_VISIBLE_AVATARS} avatars inline, surplus folds into
 *     a `[+N]` button that opens a popover with every viewer;
 *   - viewers who also have the editor open get a ✏️ corner badge;
 *   - the current user appears in their own stack (Google Docs model) and
 *     is labelled "(you)" in the popover;
 *   - the content is hidden when the only viewer is the current user (RFC
 *     open question 2) or when the presence WebSocket never connects
 *     (`usePresence` reports `status: 'error'`), while the row keeps its
 *     height;
 *   - below `md` the row renders nothing (`hidden md:flex`).
 *
 * The expanded header and the mobile header use `PresenceBanner`
 * (`presence-banner.tsx`), which shares the avatar and viewer-list pieces
 * exported here.
 */

/** Inline avatars before overflow folds into `[+N]`. */
const MAX_VISIBLE_AVATARS = 5;

/** Popover / sheet viewer-list cap (RFC open question 3). */
const VIEWER_LIST_CAP = 20;

interface LivePresenceRowProps {
  /**
   * The result of `usePresence(pageId)`. The hook is hoisted to the
   * parent so the expanded and compact (sticky) variants of this row
   * share ONE WebSocket — otherwise compact-mount would open a second
   * connection and the viewer list would lag 2-3s behind the expanded
   * row every time the header sticks.
   */
  presence: UsePresenceResult;
}

export function LivePresenceRow({ presence }: LivePresenceRowProps) {
  const { viewers, selfUserId, status } = presence;
  // The wrapper always renders with a fixed min-height, so content appearing
  // or disappearing never shifts the layout.
  const hasOthers = hasOtherViewers({ status, viewers, selfUserId });

  return (
    <div className="hidden md:flex items-center gap-2 min-h-6 md:min-h-5" data-testid="live-presence-row">
      {hasOthers && <PresenceAvatarStack viewers={viewers} selfUserId={selfUserId} />}
    </div>
  );
}

interface ViewerListProps {
  viewers: PresenceViewer[];
  selfUserId: string | null;
}

/** Wide-viewport avatar stack with `[+N]` overflow popover. */
function PresenceAvatarStack({ viewers, selfUserId }: ViewerListProps) {
  const [open, setOpen] = useState(false);
  const visible = viewers.slice(0, MAX_VISIBLE_AVATARS);
  const overflowCount = viewers.length - visible.length;

  return (
    <div className="flex items-center gap-1.5">
      <ul className="flex items-center -space-x-2" aria-label={m['page.presence_label']()}>
        {visible.map((viewer) => (
          <li key={viewer.userId} className="flex rounded-full ring-2 ring-background">
            <PresenceAvatar viewer={viewer} isSelf={viewer.userId === selfUserId} />
          </li>
        ))}
      </ul>
      {overflowCount > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            className="inline-flex h-6 items-center rounded-full bg-muted px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70"
            aria-label={m['page.presence_more']({ count: overflowCount })}
          >
            +{overflowCount}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 p-0">
            <PresenceViewerList viewers={viewers} selfUserId={selfUserId} titleId="presence-popover-title" />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

/** Stagger of the three blinking dots. */
const EDITING_DOT_DELAYS = ['[animation-delay:0s]', '[animation-delay:0.16s]', '[animation-delay:0.32s]'];

/**
 * Avatar + optional editing indicator, visual only (no tooltip, no
 * accessible name of its own). Shared by the interactive `PresenceAvatar`
 * below (which wraps this in a `Tooltip`) and `PresenceBanner`'s
 * non-interactive, `aria-hidden` avatar stack.
 *
 * `indicator: 'dots'` draws three blinking dots on the top edge instead of
 * the ✏️ corner badge, which the next avatar of a tightly stacked row would
 * cover. The dots stay within 15px (diameter minus overlap) and sit above
 * every avatar. Remaining props go to the outer span so a tooltip trigger
 * wrapping this element can attach its handlers and ref.
 */
export function PresenceAvatarVisual({
  viewer,
  avatarSize = 'sm',
  indicator = 'pencil',
  className,
  ...props
}: React.ComponentProps<'span'> & {
  viewer: PresenceViewer;
  avatarSize?: React.ComponentProps<typeof UserAvatar>['size'];
  indicator?: 'pencil' | 'dots';
}) {
  return (
    <span {...props} className={cn('relative inline-block', className)}>
      <UserAvatar user={{ name: viewer.displayName, username: viewer.username, image: viewer.avatarUrl }} size={avatarSize} />
      {viewer.isEditing &&
        (indicator === 'dots' ? (
          <span aria-hidden="true" data-testid="presence-editing-dots" className="absolute top-0 left-1/2 z-10 flex -translate-x-1/2 gap-0.5">
            {EDITING_DOT_DELAYS.map((delay) => (
              <span
                key={delay}
                className={cn(
                  'h-[3px] w-[3px] rounded-full bg-primary ring-1 ring-secondary',
                  'animate-[crowi-presence-dot_1.3s_ease-in-out_infinite] motion-reduce:animate-none motion-reduce:opacity-100',
                  delay,
                )}
              />
            ))}
          </span>
        ) : (
          <span
            role="img"
            className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-primary ring-1 ring-background"
            aria-label={m['page.presence_editing_badge']({ name: viewer.displayName || viewer.username })}
          >
            <Pencil className="h-2 w-2 text-primary-foreground" aria-hidden="true" />
          </span>
        ))}
    </span>
  );
}

/** A single avatar with optional ✏️ editing corner badge. */
function PresenceAvatar({ viewer, isSelf }: { viewer: PresenceViewer; isSelf: boolean }) {
  const displayName = viewer.displayName || viewer.username;
  const tooltip = isSelf ? `${displayName} ${m['page.presence_you']()}` : displayName;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <PresenceAvatarVisual viewer={viewer} />
      </TooltipTrigger>
      <TooltipContent>{viewer.isEditing ? `${tooltip} · ${m['page.presence_editing']()}` : tooltip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Full viewer list rendered inside the compact row's popover and
 * `PresenceBanner`'s viewer sheet.
 */
export function PresenceViewerList({ viewers, selfUserId, titleId }: ViewerListProps & { titleId?: string }) {
  const capped = viewers.slice(0, VIEWER_LIST_CAP);
  const overflowCount = viewers.length - capped.length;

  return (
    <div className="py-1">
      {titleId && (
        <p id={titleId} className="px-3 py-2 text-xs font-medium text-muted-foreground">
          {m['page.presence_popover_title']()}
        </p>
      )}
      <ul className="max-h-72 overflow-y-auto" aria-labelledby={titleId}>
        {capped.map((viewer) => {
          const isSelf = viewer.userId === selfUserId;
          const displayName = viewer.displayName || viewer.username;
          return (
            <li key={viewer.userId} className="flex items-center gap-2.5 px-3 py-1.5">
              <PresenceAvatar viewer={viewer} isSelf={isSelf} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1 text-sm">
                  <span className="truncate font-medium">{displayName}</span>
                  {isSelf && <span className="shrink-0 text-xs text-muted-foreground">{m['page.presence_you']()}</span>}
                </div>
                <div className="truncate text-xs text-muted-foreground">@{viewer.username}</div>
              </div>
              {viewer.isEditing && (
                <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs text-primary')}>
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                  {m['page.presence_editing']()}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {overflowCount > 0 && <p className="px-3 py-2 text-xs text-muted-foreground">{m['page.presence_overflow']({ count: overflowCount })}</p>}
    </div>
  );
}

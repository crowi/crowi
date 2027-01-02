'use client';

import type { Notification } from '@crowi/api-contract';
import type { LucideIcon } from 'lucide-react';
import { AtSign, CirclePause, MessageSquare, Pencil, Rss, ShieldCheck, ThumbsUp } from 'lucide-react';
import { UserAvatar } from '@/components/user-avatar';
import { cn } from '@/lib/utils';

/**
 * The action verb behind a notification, expressed as a small glyph: a
 * comment bubble, thumbs-up, @-mention, edit pencil, feed or pause. Rendered as a badge
 * over the action user's avatar so the row is scannable by event type at a
 * glance (the avatar says *who*, the badge says *what*). A permission-change
 * proposal is the reader's own, so its glyph stands in place of an avatar.
 */
const ACTION_ICONS: Record<Notification['action'], LucideIcon> = {
  COMMENT: MessageSquare,
  LIKE: ThumbsUp,
  MENTION: AtSign,
  UPDATE: Pencil,
  FEED: Rss,
  FEED_PAUSED: CirclePause,
  ACCESS_CHANGE: ShieldCheck,
};

interface NotificationAvatarProps {
  user: Notification['actionUsers'][number] | undefined;
  action: Notification['action'];
  size: 'sm' | 'md';
}

const SIZE_CONFIG = {
  sm: { avatar: 'h-6 w-6', badge: 'h-3.5 w-3.5 -right-1 -bottom-1', icon: 'h-2 w-2', glyph: 'h-3.5 w-3.5' },
  md: { avatar: 'h-8 w-8', badge: 'h-4 w-4 -right-1 -bottom-1', icon: 'h-2.5 w-2.5', glyph: 'h-4 w-4' },
} as const;

export function NotificationAvatar({ user, action, size }: NotificationAvatarProps) {
  const Icon = ACTION_ICONS[action];
  const sizes = SIZE_CONFIG[size];

  if (action === 'ACCESS_CHANGE') {
    return (
      <span
        className={cn('mt-0.5 flex shrink-0 items-center justify-center rounded-full bg-background text-muted-foreground ring-1 ring-border', sizes.avatar)}
        aria-hidden
      >
        <Icon className={sizes.glyph} />
      </span>
    );
  }

  return (
    // mt-0.5 aligns the avatar with the first line of the message text; both
    // the bell row and the list item want the same alignment, so the avatar
    // owns it rather than each call site wrapping it.
    <div className="relative mt-0.5 shrink-0">
      {user ? <UserAvatar user={user} size={size} /> : <div className={cn('rounded-full bg-muted', sizes.avatar)} aria-hidden />}
      <span
        className={cn('absolute flex items-center justify-center rounded-full bg-background text-muted-foreground ring-1 ring-border', sizes.badge)}
        aria-hidden
      >
        <Icon className={sizes.icon} />
      </span>
    </div>
  );
}

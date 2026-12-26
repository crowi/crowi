import * as m from '@paraglide/messages.js';
import { type FeedCount, formatUnreadCount, isExactZero } from '@/lib/feed-unread';
import { cn } from '@/lib/utils';

export interface UnreadCountBadgeProps {
  /** `null` when the count is unknown, which draws nothing. */
  value: FeedCount | null;
  /** Draws nothing for an exact zero. */
  hideZero?: boolean;
  className?: string;
  /** Styles the word after the number; read by screen readers only by default. */
  labelClassName?: string;
}

export function UnreadCountBadge({ value, hideZero = false, className, labelClassName = 'sr-only' }: UnreadCountBadgeProps) {
  if (!value) return null;
  const exactZero = isExactZero(value);
  if (exactZero && hideZero) return null;
  const text = formatUnreadCount(value.count, value.truncated);
  if (exactZero || text === null) {
    return (
      <span className={cn('text-sm font-medium text-muted-foreground', className)}>{exactZero ? m['feeds.unread.none']() : m['feeds.unread.partial']()}</span>
    );
  }
  return (
    <span className={cn('font-semibold tabular-nums text-primary', className)}>
      {text}
      <span className={labelClassName}>{m['feeds.unread.label']()}</span>
    </span>
  );
}

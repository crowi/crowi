import type { FeedPreviewCount as Count } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

/**
 * How many matching pages the preview does not show. Nothing is said when they could not be counted, so that
 * an unknown number never reads as none. `capped` means there are at least `value` of them.
 */
export function FeedPreviewCount({ count, shown }: { count?: Count; shown: number }) {
  const more = count ? count.value - shown : 0;
  if (!count || more <= 0) return null;
  return (
    <p className="text-sm text-muted-foreground">
      {count.capped ? m['feeds.builder.preview_more_count_at_least']({ count: more }) : m['feeds.builder.preview_more_count']({ count: more })}
    </p>
  );
}

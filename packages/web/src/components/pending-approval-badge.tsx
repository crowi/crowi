import * as m from '@paraglide/messages.js';

/** Number of users awaiting approval, at the end of a navigation row. Renders nothing at zero. */
export function PendingApprovalBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="ml-auto inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground">
      <span aria-hidden>{count}</span>
      <span className="sr-only">{m['admin.users.pending.badge_label']({ count })}</span>
    </span>
  );
}

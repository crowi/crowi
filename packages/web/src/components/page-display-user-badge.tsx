import Link from 'next/link';
import { UserAvatar } from '@/components/user-avatar';
import { displayUserHref, displayUserName, type resolveDisplayUser } from '@/lib/page-display-user';

type DisplayUser = NonNullable<ReturnType<typeof resolveDisplayUser>>;

/**
 * Avatar + (optionally `/user/<username>`-linked) display name for the user
 * credited on a page. Shared by the page meta-chip row, the portal header and
 * the history screens so they render the provenance line identically. The name
 * links to the user page only when the user is not deleted and carries a
 * `username`; otherwise it renders as plain text.
 */
export function PageDisplayUserBadge({ user, size = 'xs' }: { user: DisplayUser; size?: 'xs' | 'sm' }) {
  const href = displayUserHref(user);
  const name = displayUserName(user);
  return (
    <>
      <UserAvatar user={user} size={size} />
      {href ? (
        <Link href={href} className="text-foreground/80 hover:text-foreground hover:underline">
          {name}
        </Link>
      ) : (
        <span className="text-foreground/80">{name}</span>
      )}
    </>
  );
}

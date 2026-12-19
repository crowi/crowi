'use client';

import BoringAvatar from 'boring-avatars';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { canonicalizeLegacyAttachmentUrl } from '@/lib/attachment-url';
import { displayUserName, isDeletedDisplayUser } from '@/lib/page-display-user';
import { cn } from '@/lib/utils';

interface UserAvatarProps {
  user: {
    name?: string;
    username: string;
    image?: string | null;
    deleted?: true;
  };
  size?: 'xs' | '2xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

const sizeClasses = {
  xs: 'h-5 w-5',
  '2xs': 'h-[18px] w-[18px]',
  sm: 'h-6 w-6',
  md: 'h-8 w-8',
  xl: 'h-14 w-14',
  lg: 'h-20 w-20',
} as const;

const sizePx = {
  xs: 20,
  '2xs': 18,
  sm: 24,
  md: 32,
  xl: 56,
  lg: 80,
} as const;

const beamColors = ['#43676b', '#8eb39b', '#f0d264', '#e89a4d', '#d96d68'];

// Every deleted account draws the same avatar so neither a stored image nor a name-derived seed identifies one.
const DELETED_AVATAR_SEED = 'deleted-user';

export function UserAvatar({ user, size = 'md', className }: UserAvatarProps) {
  const deleted = isDeletedDisplayUser(user);
  const displayName = displayUserName(user);
  const seed = deleted ? DELETED_AVATAR_SEED : user.username || displayName;

  return (
    <Avatar className={cn(sizeClasses[size], className)}>
      {user.image && !deleted ? <AvatarImage src={canonicalizeLegacyAttachmentUrl(user.image)} alt={displayName} /> : null}
      <AvatarFallback className="bg-transparent p-0" aria-label={displayName}>
        <BoringAvatar size={sizePx[size]} name={seed} variant="beam" colors={beamColors} />
      </AvatarFallback>
    </Avatar>
  );
}

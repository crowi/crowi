'use client';

import { m } from '@paraglide/messages.js';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { UserAvatar } from '@/components/user-avatar';
import type { PickerUser, UserSource } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_LIMIT = 10;
/** A wiki this tool is built for has a few hundred users; the walk stops here rather than reading an unbounded list. */
const MAX_RESOLVE_PAGES = 20;

export type ResolvedUser = { state: 'loading' } | { state: 'found'; user: PickerUser } | { state: 'unknown' };

const resolveIds = async (source: UserSource, ids: readonly string[]): Promise<Map<string, PickerUser>> => {
  const wanted = new Set(ids);
  const found = new Map<string, PickerUser>();
  let cursor: number | null = source.firstCursor;
  for (let page = 0; cursor !== null && page < MAX_RESOLVE_PAGES && found.size < wanted.size; page++) {
    const body = await source.listPage(cursor);
    for (const user of body.users) if (wanted.has(user._id)) found.set(user._id, user);
    cursor = body.next;
  }
  return found;
};

/**
 * Names for user ids. `ids` are the ids already stored (read from the server), resolved once by walking the
 * source's list; users picked since are remembered here, so a pick never starts another walk.
 */
export function useKnownUsers(source: UserSource, ids: readonly string[]) {
  const [remembered, setRemembered] = useState<ReadonlyMap<string, PickerUser>>(() => new Map());
  const wanted = useMemo(() => [...new Set(ids.filter((id) => id !== ''))].sort(), [ids]);
  const walk = useQuery({
    queryKey: ['user-picker', source.key, 'resolve', wanted],
    queryFn: () => resolveIds(source, wanted),
    enabled: wanted.length > 0,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const resolve = useCallback(
    (id: string): ResolvedUser => {
      const user = remembered.get(id) ?? walk.data?.get(id);
      if (user) return { state: 'found', user };
      if (id === '' || walk.data || walk.isError || !wanted.includes(id)) return { state: 'unknown' };
      return { state: 'loading' };
    },
    [remembered, walk.data, walk.isError, wanted],
  );
  const remember = useCallback((user: PickerUser) => setRemembered((current) => new Map(current).set(user._id, user)), []);
  return { resolve, remember };
}

/** A user in one line of text: name and @username, or the id under 「不明なユーザー」 when it cannot be resolved. */
export function userText(resolved: ResolvedUser, id: string): string {
  if (resolved.state === 'found') return `${resolved.user.name || resolved.user.username} (@${resolved.user.username})`;
  if (resolved.state === 'loading') return m['common.loading']();
  return m['user_picker.unknown_user']({ id });
}

function UserLine({ user }: { user: PickerUser }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <UserAvatar user={{ name: user.name, username: user.username, image: user.image ?? null }} size="sm" />
      <span className="min-w-0 leading-tight">
        <span className="block truncate font-medium">{user.name || user.username}</span>
        <span className="text-muted-foreground block truncate text-xs">
          @{user.username}
          {user.email && (
            <>
              <span className="mx-1.5 opacity-50">·</span>
              <span className="font-mono">{user.email}</span>
            </>
          )}
        </span>
      </span>
    </span>
  );
}

interface UserPickerProps {
  source: UserSource;
  /** The chosen user's id; '' while nobody is chosen. */
  value: string;
  onChange: (user: PickerUser | null) => void;
  resolve: (id: string) => ResolvedUser;
  /** Users already listed: shown in the results but not pickable again. */
  takenIds?: ReadonlySet<string>;
  /** Visible label of the search field; without it the field is labelled for assistive technology only. */
  label?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

/**
 * Choose a user by searching for them. While a user is chosen it shows who it is, with a way to choose again; an
 * id that cannot be resolved is still shown, by id, and stays changeable.
 */
export function UserPicker({ source, value, onChange, resolve, takenIds, label, ariaLabel, disabled }: UserPickerProps) {
  const searchId = useId();
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const searching = value === '' && query.length > 0;
  const results = useQuery({
    queryKey: ['user-picker', source.key, 'search', query],
    queryFn: () => source.search(query, SEARCH_LIMIT),
    enabled: searching,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });

  const pick = (user: PickerUser | null) => {
    setText('');
    setQuery('');
    onChange(user);
  };

  if (value !== '') {
    const resolved = resolve(value);
    return (
      <div className="flex min-h-9 items-center justify-between gap-2 rounded-md border px-3 py-1" data-testid="user-picker-chosen">
        {resolved.state === 'found' ? (
          <UserLine user={resolved.user} />
        ) : (
          <span className={cn('min-w-0 truncate text-sm', resolved.state === 'unknown' && 'text-muted-foreground')}>{userText(resolved, value)}</span>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => pick(null)}>
          {m['user_picker.change']()}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {label && <Label htmlFor={searchId}>{label}</Label>}
      <Input
        id={searchId}
        type="search"
        autoComplete="off"
        aria-label={label ? undefined : ariaLabel}
        placeholder={source.matchesEmail ? m['user_picker.placeholder_with_email']() : m['user_picker.placeholder']()}
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
      />
      {searching && (
        <div data-testid="user-picker-results">
          {results.isPending && <LoadingSpinner size="sm" message={m['user_picker.searching']()} />}
          {results.isError && <ErrorAlert message={m['user_picker.search_failed']()} />}
          {results.data && results.data.length === 0 && <p className="text-muted-foreground text-sm">{m['user_picker.no_users']()}</p>}
          {results.data && results.data.length > 0 && (
            <ul className="divide-y rounded-md border" aria-label={m['user_picker.results']()}>
              {results.data.map((user) => {
                const taken = takenIds?.has(user._id) ?? false;
                return (
                  <li key={user._id}>
                    <button
                      type="button"
                      disabled={taken || disabled}
                      className={cn(
                        'flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors',
                        'hover:bg-accent focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
                        'disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent',
                      )}
                      onClick={() => pick(user)}
                    >
                      <UserLine user={user} />
                      {taken && <span className="text-muted-foreground shrink-0 text-xs">{m['user_picker.taken']()}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

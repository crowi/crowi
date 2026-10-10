'use client';

import { m } from '@paraglide/messages.js';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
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
 * Choose a user by searching for them: a combobox whose results open in a list under the field, over the content
 * below it, and are walked with the arrow keys, picked with Enter and closed with Escape or a click elsewhere. While a
 * user is chosen it shows who it is in one line, with a way to choose again; an id that cannot be resolved is still
 * shown, by id, and stays changeable.
 */
export function UserPicker({ source, value, onChange, resolve, takenIds, label, ariaLabel, disabled }: UserPickerProps) {
  const searchId = useId();
  const listId = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusSearch = useRef(false);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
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
  const users = useMemo(() => (searching ? (results.data ?? []) : []), [searching, results.data]);
  const pickable = useCallback((index: number) => !(takenIds?.has(users[index]._id) ?? false), [takenIds, users]);

  // Adjusted during render: a new result list starts on its first pickable user.
  const [seenUsers, setSeenUsers] = useState(users);
  if (seenUsers !== users) {
    setSeenUsers(users);
    setActive(users.findIndex((_, index) => pickable(index)));
  }

  // "Change" swaps the chosen line for the search field; the field takes the focus the button had.
  useEffect(() => {
    if (value === '' && focusSearch.current) {
      focusSearch.current = false;
      inputRef.current?.focus();
    }
  }, [value]);

  const showList = open && searching && !disabled;
  const optionId = (index: number) => `${listId}-option-${index}`;

  const pick = (user: PickerUser | null) => {
    setText('');
    setQuery('');
    setOpen(false);
    onChange(user);
  };

  const move = (step: 1 | -1) => {
    if (users.length === 0) return;
    let next = active;
    for (let i = 0; i < users.length; i++) {
      next = (next + step + users.length) % users.length;
      if (pickable(next)) break;
    }
    if (!pickable(next)) return;
    setActive(next);
    listRef.current?.children[next]?.scrollIntoView?.({ block: 'nearest' });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        if (!showList) setOpen(true);
        else move(event.key === 'ArrowDown' ? 1 : -1);
        return;
      case 'Enter':
        // Enter in the field never submits the form around it.
        if (!searching) return;
        event.preventDefault();
        if (showList && active >= 0 && pickable(active)) pick(users[active]);
        return;
      case 'Escape':
        if (showList) {
          event.preventDefault();
          setOpen(false);
        }
        return;
    }
  };

  if (value !== '') {
    const resolved = resolve(value);
    return (
      <div className="flex h-9 min-w-0 items-center gap-2 rounded-md border pr-1 pl-2" data-testid="user-picker-chosen">
        {resolved.state === 'found' ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-sm">
            <UserAvatar user={{ name: resolved.user.name, username: resolved.user.username, image: resolved.user.image ?? null }} size="xs" />
            <span className="truncate font-medium">{resolved.user.name || resolved.user.username}</span>
            <span className="text-muted-foreground hidden truncate text-xs sm:inline">@{resolved.user.username}</span>
          </span>
        ) : (
          <span className={cn('min-w-0 flex-1 truncate text-sm', resolved.state === 'unknown' && 'text-muted-foreground')}>{userText(resolved, value)}</span>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 px-2 text-xs"
          disabled={disabled}
          onClick={() => {
            focusSearch.current = true;
            pick(null);
          }}
        >
          {m['user_picker.change']()}
        </Button>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-2">
      {label && <Label htmlFor={searchId}>{label}</Label>}
      <Popover open={showList} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div ref={anchorRef}>
            <Input
              ref={inputRef}
              id={searchId}
              type="search"
              role="combobox"
              autoComplete="off"
              aria-label={label ? undefined : ariaLabel}
              aria-autocomplete="list"
              aria-expanded={showList}
              aria-controls={showList ? listId : undefined}
              aria-activedescendant={showList && active >= 0 ? optionId(active) : undefined}
              placeholder={source.matchesEmail ? m['user_picker.placeholder_with_email']() : m['user_picker.placeholder']()}
              value={text}
              disabled={disabled}
              onChange={(e) => {
                setText(e.target.value);
                setOpen(true);
              }}
              onFocus={() => setOpen(true)}
              onKeyDown={onKeyDown}
            />
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          className="max-h-72 w-(--radix-popover-trigger-width) min-w-64 overflow-y-auto p-1"
          data-testid="user-picker-results"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // The field is outside the list but belongs to it: typing or clicking there keeps the list open.
            if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
          }}
        >
          {results.isPending && <LoadingSpinner size="sm" message={m['user_picker.searching']()} />}
          {results.isError && <ErrorAlert message={m['user_picker.search_failed']()} />}
          {results.data && users.length === 0 && <p className="text-muted-foreground px-2 py-1.5 text-sm">{m['user_picker.no_users']()}</p>}
          {users.length > 0 && (
            <ul ref={listRef} id={listId} role="listbox" aria-label={m['user_picker.results']()}>
              {users.map((user, index) => {
                const taken = !pickable(index);
                return (
                  <li
                    key={user._id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    aria-disabled={taken || undefined}
                    className={cn(
                      'flex cursor-pointer items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-sm',
                      index === active && 'bg-accent text-accent-foreground',
                      taken && 'cursor-default opacity-60',
                    )}
                    // Keep the focus in the field while an option is clicked.
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => !taken && setActive(index)}
                    onClick={() => !taken && pick(user)}
                  >
                    <UserLine user={user} />
                    {taken && <span className="text-muted-foreground shrink-0 text-xs">{m['user_picker.taken']()}</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

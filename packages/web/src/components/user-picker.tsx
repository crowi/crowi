'use client';

import * as m from '@paraglide/messages.js';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { UserAvatar } from '@/components/user-avatar';
import { displayUserName, isDeletedDisplayUser } from '@/lib/page-display-user';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import type { PickerUser, UserSource } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_LIMIT = 10;

export type ResolvedUser = { state: 'found'; user: PickerUser } | { state: 'unknown' };

/** Users the server named for the ids it returned, keyed by id. */
export type NamedUsers = Readonly<Record<string, { name: string; username: string; deleted?: true }>>;

/** A user id named from the map the server sent with it. */
export const resolveNamed = (named: NamedUsers, id: string): ResolvedUser => {
  const known = named[id];
  return known
    ? { state: 'found', user: { _id: id, name: known.name, username: known.username, ...(known.deleted ? { deleted: true as const } : {}) } }
    : { state: 'unknown' };
};

/**
 * Names for user ids: the ids the server returned are named from the map it sent with them, and users picked since are
 * remembered here.
 */
export function useKnownUsers(named: NamedUsers) {
  const [remembered, setRemembered] = useState<ReadonlyMap<string, PickerUser>>(() => new Map());
  const resolve = useCallback(
    (id: string): ResolvedUser => {
      const picked = remembered.get(id);
      return picked ? { state: 'found', user: picked } : resolveNamed(named, id);
    },
    [remembered, named],
  );
  const remember = useCallback((user: PickerUser) => setRemembered((current) => new Map(current).set(user._id, user)), []);
  return { resolve, remember };
}

/** A user in one line of text: name and @username, or the id under 「不明なユーザー」 when it cannot be resolved. */
export function userText(resolved: ResolvedUser, id: string): string {
  if (resolved.state === 'found') {
    if (isDeletedDisplayUser(resolved.user)) return displayUserName(resolved.user);
    return `${displayUserName(resolved.user)} (@${resolved.user.username})`;
  }
  return m['user_picker.unknown_user']({ id });
}

/** A user as a list shows one: avatar, name, and @username (with the email where the source exposes it). */
export function UserLine({ user }: { user: PickerUser }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <UserAvatar user={{ name: user.name, username: user.username, image: user.image ?? null, deleted: user.deleted }} size="sm" />
      <span className="min-w-0 leading-tight">
        <span className="block truncate font-medium">{displayUserName(user)}</span>
        <span className="text-muted-foreground block truncate text-xs">
          {!isDeletedDisplayUser(user) && <>@{user.username}</>}
          {user.email && !isDeletedDisplayUser(user) && (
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
}

/**
 * Choose a user by searching for them: a combobox whose results open in a list under the field, over the content
 * below it, and are walked with the arrow keys, picked with Enter and closed with Escape or a click elsewhere. While a
 * user is chosen it shows who it is in one line, with a way to choose again; an id that cannot be resolved is still
 * shown, by id, and stays changeable.
 */
export function UserPicker({ source, value, onChange, resolve, takenIds, label, ariaLabel }: UserPickerProps) {
  const searchId = useId();
  const listId = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusSearch = useRef(false);
  const [text, setText] = useState('');
  const query = useDebouncedValue(text.trim(), SEARCH_DEBOUNCE_MS);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const searching = value === '' && query.length > 0;
  const results = useQuery({
    queryKey: [...source.queryKey, 'search', query],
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

  const showList = open && searching;
  const optionId = (index: number) => `${listId}-option-${index}`;

  const pick = (user: PickerUser | null) => {
    setText('');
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
    // Safari reports the Enter that confirms a conversion after `compositionend`, so only `keyCode` 229 marks it there.
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing && event.key !== 'Enter') return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        if (!showList) setOpen(true);
        else move(event.key === 'ArrowDown' ? 1 : -1);
        return;
      case 'Enter':
        // Enter in the field never submits the form around it, not even while empty or before the search runs.
        event.preventDefault();
        if (!composing && showList && active >= 0 && pickable(active)) pick(users[active]);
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
            <UserAvatar
              user={{ name: resolved.user.name, username: resolved.user.username, image: resolved.user.image ?? null, deleted: resolved.user.deleted }}
              size="xs"
            />
            <span className="truncate font-medium">{displayUserName(resolved.user)}</span>
            {!isDeletedDisplayUser(resolved.user) && <span className="text-muted-foreground hidden truncate text-xs sm:inline">@{resolved.user.username}</span>}
          </span>
        ) : (
          <span className="text-muted-foreground min-w-0 flex-1 truncate text-sm">{userText(resolved, value)}</span>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 px-2 text-xs"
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

'use client';

import type { SlackChannel, SlackChannelPrivateChannels } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Lock, Search } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { type FeedNotifyChannel, filterSlackChannels, slackChannelLabel } from '@/lib/feed-notify';
import { cn } from '@/lib/utils';

export interface SlackChannelPickerProps {
  channels: readonly SlackChannel[];
  /** Why private channels may be missing; null while the list is not read. */
  privateChannels: SlackChannelPrivateChannels | null;
  /** The chosen channel, shown also while the list cannot be read. */
  value: FeedNotifyChannel | null;
  onChange: (channel: { id: string; name: string; isPrivate: boolean }) => void;
  disabled?: boolean;
  /** Ids of the texts under the field: its note and, when refused, the reason. */
  describedBy?: string;
  invalid?: boolean;
}

const PRIVATE_REASONS: Partial<Record<SlackChannelPrivateChannels, () => string>> = {
  'app-update-needed': () => m['feeds.notify.channel_private_reason.app_update_needed'](),
  'no-email': () => m['feeds.notify.channel_private_reason.no_email'](),
  'no-slack-user': () => m['feeds.notify.channel_private_reason.no_slack_user'](),
  unavailable: () => m['feeds.notify.channel_private_reason.unavailable'](),
};

/** A search field over the channel list; the value is always one of its entries, never the typed text. */
export function SlackChannelPicker({ channels, privateChannels, value, onChange, disabled, describedBy, invalid }: SlackChannelPickerProps) {
  const id = useId();
  const listId = `${id}list`;
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const { options, hasMore } = filterSlackChannels(channels, query ?? '');
  const expanded = open && !disabled;
  const activeOption = expanded ? options[active] : undefined;
  const reason = privateChannels ? PRIVATE_REASONS[privateChannels] : undefined;
  const chosenLabel = value ? (value.name === null ? m['feeds.notify.channel_private_hidden']() : slackChannelLabel(value.name)) : '';

  const show = () => {
    setOpen(true);
    setActive(
      Math.max(
        0,
        filterSlackChannels(channels, '').options.findIndex((channel) => channel.id === value?.id),
      ),
    );
  };
  const hide = () => {
    setOpen(false);
    setQuery(null);
  };
  const choose = (channel: SlackChannel) => {
    onChange({ id: channel.id, name: channel.name, isPrivate: channel.isPrivate });
    hide();
  };
  const move = (index: number) => {
    if (options.length === 0) return;
    const next = (index + options.length) % options.length;
    setActive(next);
    // The options are the list's first children, in order.
    listRef.current?.children[next]?.scrollIntoView?.({ block: 'nearest' });
  };

  return (
    <div className="relative w-full max-w-sm min-w-0">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input
        role="combobox"
        className="pl-8"
        aria-label={m['feeds.notify.channel']()}
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={activeOption ? `${id}option${active}` : undefined}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        placeholder={m['feeds.notify.channel_search']()}
        disabled={disabled}
        value={expanded && query !== null ? query : chosenLabel}
        onFocus={(event) => {
          event.currentTarget.select();
          show();
        }}
        onClick={() => !open && show()}
        onBlur={hide}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          setActive(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (expanded) move(active + (event.key === 'ArrowDown' ? 1 : -1));
            else show();
          } else if (event.key === 'Enter' && expanded) {
            event.preventDefault();
            if (activeOption) choose(activeOption);
          } else if (event.key === 'Escape' && expanded) {
            event.preventDefault();
            hide();
          }
        }}
      />
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={m['feeds.notify.channel']()}
        hidden={!expanded}
        // Keeps focus in the field, so a press on an entry is not lost to the blur.
        onPointerDown={(event) => event.preventDefault()}
        className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
      >
        {options.map((channel, index) => (
          <li
            key={channel.id}
            id={`${id}option${index}`}
            role="option"
            aria-selected={index === active}
            className={cn('cursor-pointer rounded-sm px-2 py-1.5 [overflow-wrap:anywhere]', index === active && 'bg-accent text-accent-foreground')}
            onClick={() => choose(channel)}
          >
            {slackChannelLabel(channel.name)}
            {channel.isPrivate && (
              <span className="ml-2 inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Lock className="size-3.5" aria-hidden />
                {m['feeds.notify.channel_private_badge']()}
              </span>
            )}
          </li>
        ))}
        {options.length === 0 && (
          <li role="presentation" className="px-2 py-1.5 text-muted-foreground">
            {m['feeds.notify.channel_none']()}
            {reason && <span className="mt-1 block text-xs [overflow-wrap:anywhere]">{reason()}</span>}
          </li>
        )}
        {hasMore && (
          <li role="presentation" className="px-2 py-1.5 text-muted-foreground">
            {m['feeds.notify.channel_narrow']()}
          </li>
        )}
      </ul>
    </div>
  );
}

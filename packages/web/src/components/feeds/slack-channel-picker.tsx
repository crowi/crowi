'use client';

import type { SlackChannel } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Search } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { filterSlackChannels, slackChannelLabel } from '@/lib/feed-notify';
import { cn } from '@/lib/utils';

export interface SlackChannelPickerProps {
  channels: readonly SlackChannel[];
  /** The chosen channel, shown also while the list cannot be read. */
  value: { id: string; name: string } | null;
  onChange: (channel: { id: string; name: string }) => void;
  disabled?: boolean;
  /** Ids of the texts under the field: its note and, when refused, the reason. */
  describedBy?: string;
  invalid?: boolean;
}

/** A search field over the channel list; the value is always one of its entries, never the typed text. */
export function SlackChannelPicker({ channels, value, onChange, disabled, describedBy, invalid }: SlackChannelPickerProps) {
  const id = useId();
  const listId = `${id}list`;
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const { options, hasMore } = filterSlackChannels(channels, query ?? '');
  const expanded = open && !disabled;
  const activeOption = expanded ? options[active] : undefined;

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
    onChange({ id: channel.id, name: channel.name });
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
        value={expanded && query !== null ? query : value ? slackChannelLabel(value.name) : ''}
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
          </li>
        ))}
        {options.length === 0 && (
          <li role="presentation" className="px-2 py-1.5 text-muted-foreground">
            {m['feeds.notify.channel_none']()}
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

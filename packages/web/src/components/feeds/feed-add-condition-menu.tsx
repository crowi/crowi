'use client';

import type { FeedSchemaConditionDoc } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Plus } from 'lucide-react';
import { type Ref, useRef } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FIELD_LABELS } from '@/lib/feed-labels';

export type FeedAddConditionKind = 'path' | 'author' | 'lastUpdater' | 'updatedWithin' | 'depth' | 'createdAt' | 'updatedAt' | 'type' | 'text';

export interface FeedAddConditionMenuProps {
  conditions: readonly FeedSchemaConditionDoc[];
  disabled?: boolean;
  label: string;
  /** Id of an error about the conditions as a whole. */
  describedBy?: string;
  /** Present where a keyword condition belongs. It stays listed, disabled with the reason, when it cannot be added. */
  keyword?: { disabledReason?: string };
  onAdd: (kind: FeedAddConditionKind) => void;
  /** Runs once the menu has closed after adding, when focus can be moved to the new row. */
  onAdded: () => void;
  triggerRef?: Ref<HTMLButtonElement>;
}

type Entry = { kind: FeedAddConditionKind; field: string; label: () => string };

const COMMON: Entry[] = [
  { kind: 'path', field: 'path', label: FIELD_LABELS.path },
  { kind: 'text', field: 'text', label: FIELD_LABELS.text },
  { kind: 'author', field: 'author', label: FIELD_LABELS.author },
  { kind: 'lastUpdater', field: 'lastUpdater', label: FIELD_LABELS.lastUpdater },
  { kind: 'updatedWithin', field: 'updatedAt', label: () => m['feeds.builder.add_updated_within']() },
];

const MORE: Entry[] = [
  { kind: 'depth', field: 'depth', label: FIELD_LABELS.depth },
  { kind: 'createdAt', field: 'createdAt', label: FIELD_LABELS.createdAt },
  { kind: 'updatedAt', field: 'updatedAt', label: FIELD_LABELS.updatedAt },
  { kind: 'type', field: 'type', label: FIELD_LABELS.type },
];

export function FeedAddConditionMenu({ conditions, disabled = false, label, describedBy, keyword, onAdd, onAdded, triggerRef }: FeedAddConditionMenuProps) {
  // The new row takes the focus, so the menu must not hand it back to its trigger. Focus can only move there after the
  // menu's focus trap is gone.
  const added = useRef(false);
  const offered = (entries: Entry[]) =>
    entries.filter((entry) => (entry.kind === 'text' ? !!keyword : !conditions.some((doc) => doc.field === entry.field && !doc.available)));

  const group = (title: string, entries: Entry[]) =>
    entries.length > 0 && (
      <>
        <DropdownMenuLabel>{title}</DropdownMenuLabel>
        {entries.map((entry) => (
          <DropdownMenuItem
            key={entry.kind}
            disabled={entry.kind === 'text' && !!keyword?.disabledReason}
            onSelect={() => {
              added.current = true;
              onAdd(entry.kind);
            }}
          >
            {entry.kind === 'text' && keyword?.disabledReason ? (
              <span className="min-w-0">
                <span className="block">{entry.label()}</span>
                <span className="block max-w-64 whitespace-normal text-xs">{keyword.disabledReason}</span>
              </span>
            ) : (
              entry.label()
            )}
          </DropdownMenuItem>
        ))}
      </>
    );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} type="button" variant="outline" size="sm" disabled={disabled} aria-describedby={describedBy}>
          <Plus className="h-4 w-4" aria-hidden />
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          if (!added.current) return;
          added.current = false;
          event.preventDefault();
          onAdded();
        }}
      >
        {group(m['feeds.builder.add_common'](), offered(COMMON))}
        <DropdownMenuSeparator />
        {group(m['feeds.builder.add_more'](), offered(MORE))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

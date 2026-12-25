'use client';

import type { FeedSchemaConditionDoc } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Plus } from 'lucide-react';
import { type Ref, useId, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FIELD_LABELS } from '@/lib/feed-labels';

export type FeedAddConditionKind = 'path' | 'author' | 'lastUpdater' | 'updatedWithin' | 'depth' | 'createdAt' | 'updatedAt' | 'type' | 'text';

export interface FeedAddConditionBarProps {
  ref?: Ref<HTMLDivElement>;
  label: string;
  conditions: readonly FeedSchemaConditionDoc[];
  /** The fields that already have a row in this section. */
  present: readonly string[];
  limitReached: boolean;
  maxConditions: number;
  /** Present where a keyword condition belongs. It stays listed, disabled with the reason, when it cannot be added. */
  keyword?: { disabledReason?: string };
  /** `menu` lists the kinds under one button named by `label`, instead of a button for each. */
  variant?: 'buttons' | 'menu';
  /** Id of an error about the conditions as a whole. */
  describedBy?: string;
  onAdd: (kind: FeedAddConditionKind) => void;
}

type Entry = { kind: FeedAddConditionKind; field: string; label: () => string };

const ENTRIES: Entry[] = [
  { kind: 'path', field: 'path', label: FIELD_LABELS.path },
  { kind: 'text', field: 'text', label: FIELD_LABELS.text },
  { kind: 'author', field: 'author', label: FIELD_LABELS.author },
  { kind: 'lastUpdater', field: 'lastUpdater', label: FIELD_LABELS.lastUpdater },
  { kind: 'updatedWithin', field: 'updatedAt', label: () => m['feeds.builder.add_updated_within']() },
  { kind: 'createdAt', field: 'createdAt', label: FIELD_LABELS.createdAt },
  { kind: 'depth', field: 'depth', label: FIELD_LABELS.depth },
  { kind: 'updatedAt', field: 'updatedAt', label: FIELD_LABELS.updatedAt },
  { kind: 'type', field: 'type', label: FIELD_LABELS.type },
];

const BUTTON = 'h-auto min-h-7 max-w-full whitespace-normal px-[9px] text-[13px] [overflow-wrap:anywhere]';

export function FeedAddConditionBar({
  ref,
  label,
  conditions,
  present,
  limitReached,
  maxConditions,
  keyword,
  variant = 'buttons',
  describedBy,
  onAdd,
}: FeedAddConditionBarProps) {
  const labelId = useId();
  const reasonId = useId();
  // A choice is applied once the menu has closed: while it is open it keeps the focus from the row being added.
  const chosen = useRef<FeedAddConditionKind | null>(null);
  // A section takes one row per field. A keyword is judged by `keyword`, so that its reason can be shown.
  const offered = ENTRIES.filter(
    (entry) => !present.includes(entry.field) && (entry.kind === 'text' ? !!keyword : !conditions.some((doc) => doc.field === entry.field && !doc.available)),
  );
  const reason = offered.some((entry) => entry.kind === 'text') ? keyword?.disabledReason : undefined;
  let note: string | undefined;
  if (limitReached) note = m['feeds.builder.condition_too_many']({ max: maxConditions });
  else if (offered.length === 0) note = m['feeds.builder.add_none']();

  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby={variant === 'buttons' ? labelId : undefined}
      aria-label={variant === 'menu' ? label : undefined}
      aria-describedby={describedBy}
      className="min-w-0 space-y-2 bg-muted/45 px-3.5 py-2.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {variant === 'menu' ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" className={BUTTON} disabled={limitReached || offered.length === 0}>
                <Plus className="size-3.5" aria-hidden />
                {label}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              onCloseAutoFocus={(event) => {
                const kind = chosen.current;
                chosen.current = null;
                if (kind === null) return;
                // The focus goes to the new row, not back to the button.
                event.preventDefault();
                onAdd(kind);
              }}
            >
              {offered.map((entry) => (
                <DropdownMenuItem
                  key={entry.kind}
                  onSelect={() => {
                    chosen.current = entry.kind;
                  }}
                >
                  {entry.label()}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            <span id={labelId} className="text-xs text-muted-foreground">
              {label}
            </span>
            {offered.map((entry) => (
              <Button
                key={entry.kind}
                type="button"
                variant="outline"
                size="sm"
                className={BUTTON}
                disabled={limitReached || (entry.kind === 'text' && !!reason)}
                aria-describedby={entry.kind === 'text' && reason ? reasonId : undefined}
                onClick={() => onAdd(entry.kind)}
              >
                <Plus className="size-3.5" aria-hidden />
                {entry.label()}
              </Button>
            ))}
          </>
        )}
      </div>
      {reason && (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {reason}
        </p>
      )}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

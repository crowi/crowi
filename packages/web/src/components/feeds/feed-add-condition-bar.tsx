'use client';

import type { FeedSchemaConditionDoc } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Plus } from 'lucide-react';
import { type Ref, useId } from 'react';
import { Button } from '@/components/ui/button';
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
  { kind: 'depth', field: 'depth', label: FIELD_LABELS.depth },
  { kind: 'createdAt', field: 'createdAt', label: FIELD_LABELS.createdAt },
  { kind: 'updatedAt', field: 'updatedAt', label: FIELD_LABELS.updatedAt },
  { kind: 'type', field: 'type', label: FIELD_LABELS.type },
];

export function FeedAddConditionBar({ ref, label, conditions, present, limitReached, maxConditions, keyword, describedBy, onAdd }: FeedAddConditionBarProps) {
  const labelId = useId();
  const reasonId = useId();
  // A section takes one row per field. A keyword is judged by `keyword`, so that its reason can be shown.
  const offered = ENTRIES.filter(
    (entry) => !present.includes(entry.field) && (entry.kind === 'text' ? !!keyword : !conditions.some((doc) => doc.field === entry.field && !doc.available)),
  );
  const reason = offered.some((entry) => entry.kind === 'text') ? keyword?.disabledReason : undefined;
  let note: string | undefined;
  if (limitReached) note = m['feeds.builder.condition_too_many']({ max: maxConditions });
  else if (offered.length === 0) note = m['feeds.builder.add_none']();

  return (
    <div ref={ref} role="group" aria-labelledby={labelId} aria-describedby={describedBy} className="min-w-0 space-y-2 bg-muted/40 p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span id={labelId} className="text-xs text-muted-foreground">
          {label}
        </span>
        {offered.map((entry) => (
          <Button
            key={entry.kind}
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal [overflow-wrap:anywhere]"
            disabled={limitReached || (entry.kind === 'text' && !!reason)}
            aria-describedby={entry.kind === 'text' && reason ? reasonId : undefined}
            onClick={() => onAdd(entry.kind)}
          >
            <Plus className="h-4 w-4" aria-hidden />
            {entry.label()}
          </Button>
        ))}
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

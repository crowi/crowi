'use client';

import type { FeedResponseDefinition, FeedVisibility } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ChevronRight } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { describeFeedDefinition, displayRoleName, type FeedDefinitionViewRow, toLocalDateTimeInput } from '@/lib/feed-definition';
import { FIELD_LABELS, PATH_MODE_LABELS, TYPE_LABELS, UNIT_LABELS } from '@/lib/feed-labels';
import { displayUserName } from '@/lib/page-display-user';
import { cn } from '@/lib/utils';

export interface FeedDefinitionPanelProps {
  definition: FeedResponseDefinition;
  visibility: FeedVisibility;
}

const formatInstant = (iso: string) => toLocalDateTimeInput(iso).replace('T', ' ') || iso;

function formatWithin(within: string): string {
  const unit = within.slice(-1) as keyof typeof UNIT_LABELS;
  return `${within.slice(0, -1)} ${UNIT_LABELS[unit]()}`;
}

/** A labelled value inside a condition's description, for conditions with more than one part. */
function Part({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <span className="text-muted-foreground">{label}</span> <span>{value}</span>
    </div>
  );
}

function ConditionValue({ row }: { row: FeedDefinitionViewRow }) {
  switch (row.kind) {
    case 'path':
      return (
        <>
          <div className="text-muted-foreground">{PATH_MODE_LABELS[row.op]()}</div>
          {row.values.map((value, index) => (
            // One condition may repeat a value, so the value alone is not a key.
            <div key={`${index}-${value}`} className="font-mono [overflow-wrap:anywhere]">
              {value}
            </div>
          ))}
        </>
      );
    case 'depth':
      return (
        <>
          {row.min !== undefined && <Part label={m['feeds.builder.depth_min']()} value={row.min} />}
          {row.max !== undefined && <Part label={m['feeds.builder.depth_max']()} value={row.max} />}
        </>
      );
    case 'author':
    case 'lastUpdater':
      return (
        <>
          {row.users.map((user) => (
            <div key={user.id} className="[overflow-wrap:anywhere]">
              {displayUserName(user, user.username)}
            </div>
          ))}
          {row.roles?.map((role, index) => (
            // A stored condition may repeat a role, so the id alone is not a key.
            <div key={`${index}-${'id' in role ? role.id : 'hidden'}`} className="[overflow-wrap:anywhere]">
              <span className="text-muted-foreground">{m['feeds.roles.label']()}</span>{' '}
              <span>{'name' in role ? displayRoleName(role.name) : m['feeds.roles.hidden']()}</span>
            </div>
          ))}
          {row.viewer && <div>{m['feeds.builder.viewer']()}</div>}
        </>
      );
    case 'createdAt':
    case 'updatedAt':
      return (
        <>
          {typeof row.after === 'string' && <Part label={m['feeds.builder.time_start_after']()} value={formatInstant(row.after)} />}
          {typeof row.after === 'object' && <Part label={m['feeds.builder.time_start_within']()} value={formatWithin(row.after.within)} />}
          {row.before !== undefined && <Part label={m['feeds.builder.time_before']()} value={formatInstant(row.before)} />}
        </>
      );
    case 'type':
      return (
        <>
          {row.in.map((type) => (
            <div key={type}>{TYPE_LABELS[type]()}</div>
          ))}
        </>
      );
    case 'text':
      return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{row.query}</div>;
    case 'locked':
      return <div>{m['feeds.view.locked_condition']()}</div>;
  }
}

function ConditionList({ heading, rows }: { heading: string; rows: FeedDefinitionViewRow[] }) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-sm font-medium">{heading}</h3>
      <dl className="space-y-2 text-sm">
        {rows.map((row, index) => (
          // Rows have no identity of their own and never reorder.
          <div key={index} className="grid grid-cols-1 gap-x-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
            <dt className="text-muted-foreground">{FIELD_LABELS[row.kind]()}</dt>
            <dd className="min-w-0">
              <ConditionValue row={row} />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function FeedDefinitionPanel({ definition, visibility }: FeedDefinitionPanelProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const view = describeFeedDefinition(definition);

  return (
    <div className="space-y-2">
      <Button variant="ghost" size="sm" className="-ml-2" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn('h-4 w-4', open && 'rotate-90')} />
        {m['feeds.view.conditions_toggle']()}
      </Button>
      <div id={panelId} hidden={!open} className="space-y-3 rounded-lg border p-3">
        {visibility === 'workspace' && (
          <p role="note" className="text-sm text-muted-foreground">
            {m['feeds.view.conditions_visible']()}
          </p>
        )}
        {view.lockedDefinition ? (
          <p className="text-sm">{m['feeds.view.locked_condition']()}</p>
        ) : (
          <>
            <ConditionList heading={m['feeds.builder.match_heading']()} rows={view.match} />
            {view.exclude.length > 0 && <ConditionList heading={m['feeds.builder.exclude_heading']()} rows={view.exclude} />}
          </>
        )}
      </div>
    </div>
  );
}

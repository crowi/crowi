'use client';

import type { FeedResponseDefinition, FeedVisibility } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { describeFeedDefinition, displayRoleName, type FeedDefinitionViewRow, toLocalDateTimeInput } from '@/lib/feed-definition';
import { FIELD_LABELS, PATH_MODE_LABELS, TYPE_LABELS, UNIT_LABELS } from '@/lib/feed-labels';
import { displayUserName } from '@/lib/page-display-user';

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

const ROW_CLASSNAME = 'grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 py-[5px]';

function ConditionList({ rows }: { rows: FeedDefinitionViewRow[] }) {
  return (
    <dl>
      {rows.map((row, index) => (
        // Rows have no identity of their own and never reorder.
        <div key={index} className={ROW_CLASSNAME}>
          <dt className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{FIELD_LABELS[row.kind]()}</dt>
          <dd className="min-w-0">
            <ConditionValue row={row} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function FeedDefinitionPanel({ definition, visibility }: FeedDefinitionPanelProps) {
  const view = describeFeedDefinition(definition);

  return (
    <div className="my-[22px] border-y py-2 text-sm leading-normal">
      {view.lockedDefinition ? (
        <p className="py-[5px]">{m['feeds.view.locked_condition']()}</p>
      ) : (
        <>
          <ConditionList rows={view.match} />
          {view.exclude.length > 0 && (
            <>
              <h3 className="pt-2 font-medium">{m['feeds.builder.exclude_heading']()}</h3>
              <ConditionList rows={view.exclude} />
            </>
          )}
        </>
      )}
      <dl>
        <div className={ROW_CLASSNAME}>
          <dt className="text-muted-foreground">{m['feeds.builder.visibility']()}</dt>
          <dd className="min-w-0">{visibility === 'workspace' ? m['feeds.list.badge_shared']() : m['feeds.list.badge_private']()}</dd>
        </div>
      </dl>
      {visibility === 'workspace' && (
        <p role="note" className="py-[5px] text-muted-foreground">
          {m['feeds.view.conditions_visible']()}
        </p>
      )}
    </div>
  );
}

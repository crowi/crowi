'use client';

import type { Feed, FeedResponseDefinition, FeedVisibility } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { Fragment, type ReactNode } from 'react';
import { describeFeedDefinition, displayRoleName, type FeedDefinitionViewRow, toLocalDateTimeInput } from '@/lib/feed-definition';
import { FIELD_LABELS, TYPE_LABELS, UNIT_LABELS, VISIBILITY_LABELS } from '@/lib/feed-labels';
import { displayUserName } from '@/lib/page-display-user';

export interface FeedDefinitionPanelProps {
  definition: FeedResponseDefinition;
  visibility: FeedVisibility;
  /** Who a restricted feed is shared with; the server sends it to the owner only. */
  audience?: Feed['audience'];
  /** Where the feed is delivered; the row is left out without it. */
  notification?: string;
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

/** Several values of one condition as a single wrapping run, separated the way the locale lists things. */
function Run({ items }: { items: ReactNode[] }) {
  const parts = new Intl.ListFormat(getLocale(), { style: 'narrow', type: 'conjunction' }).formatToParts(items.map((_, index) => String(index)));
  return (
    <div className="[overflow-wrap:anywhere]">
      {parts.map((part, index) => (
        // A stored condition may repeat a value, so position is the identity.
        <Fragment key={index}>{part.type === 'element' ? items[Number(part.value)] : part.value}</Fragment>
      ))}
    </div>
  );
}

function ConditionValue({ row }: { row: FeedDefinitionViewRow }) {
  switch (row.kind) {
    case 'path':
      return (
        <>
          {row.values.map((value, index) => (
            // One condition may repeat a value, so the value alone is not a key.
            <div key={`${index}-${value}`} className="[overflow-wrap:anywhere]">
              <span className="font-mono">{value}</span>
              {row.op === 'exact' && <span className="text-muted-foreground">{m['feeds.view.this_page_only']()}</span>}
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
        <Run
          items={[
            ...row.users.map((user) => <span key={user.id}>{displayUserName(user, user.username)}</span>),
            // A stored condition may repeat a role, so the id alone is not a key.
            ...(row.roles ?? []).map((role, index) => (
              <span key={`${index}-${'id' in role ? role.id : 'hidden'}`}>{'name' in role ? displayRoleName(role.name) : m['feeds.roles.hidden']()}</span>
            )),
            ...(row.viewer ? [<span key="viewer">{m['feeds.builder.viewer']()}</span>] : []),
          ]}
        />
      );
    case 'createdAt':
    case 'updatedAt':
      return (
        <>
          {typeof row.after === 'string' && <Part label={m['feeds.builder.time_start_after']()} value={formatInstant(row.after)} />}
          {typeof row.after === 'object' && <div>{m['feeds.view.within']({ period: formatWithin(row.after.within) })}</div>}
          {row.before !== undefined && <Part label={m['feeds.builder.time_before']()} value={formatInstant(row.before)} />}
        </>
      );
    case 'type':
      return <Run items={row.in.map((type) => <span key={type}>{TYPE_LABELS[type]()}</span>)} />;
    case 'text':
      return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{row.query}</div>;
    case 'locked':
      return <div>{m['feeds.view.locked_condition']()}</div>;
  }
}

function AudienceValue({ audience }: { audience: NonNullable<Feed['audience']> }) {
  return (
    <Run
      items={[
        ...audience.roles.map((role, index) => (
          <span key={`role-${index}`}>{'name' in role ? m['feeds.builder.role_chip']({ name: displayRoleName(role.name) }) : m['feeds.roles.hidden']()}</span>
        )),
        ...audience.users.map((user) => (
          <span key={user.id}>{user.deleted ? m['feeds.builder.deleted_user_chip']() : displayUserName(user, user.username)}</span>
        )),
      ]}
    />
  );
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

export function FeedDefinitionPanel({ definition, visibility, audience, notification }: FeedDefinitionPanelProps) {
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
          <dd className="min-w-0">{visibility === 'restricted' && audience ? <AudienceValue audience={audience} /> : VISIBILITY_LABELS[visibility]()}</dd>
        </div>
        {notification !== undefined && (
          <div className={ROW_CLASSNAME}>
            <dt className="text-muted-foreground">{m['feeds.notify.title']()}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{notification}</dd>
          </div>
        )}
      </dl>
      {visibility !== 'private' && (
        <p role="note" className="py-[5px] text-muted-foreground">
          {visibility === 'restricted' ? m['feeds.view.conditions_visible_restricted']() : m['feeds.view.conditions_visible']()}
        </p>
      )}
    </div>
  );
}

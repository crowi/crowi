'use client';

import type { Feed } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { ArrowLeft, Bell, CheckCheck, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { slackSummaryText } from '@/lib/feed-notify';
import { type FeedCount, isExactZero } from '@/lib/feed-unread';
import { FeedDefinitionPanel } from './feed-definition-panel';
import { FeedDegradedNote } from './feed-degraded-note';
import type { FeedDeleteMode } from './feed-delete-dialog';

export interface FeedCoverProps {
  feed: Feed;
  /** The clauses the shown rows were found without. */
  clauses: readonly string[];
  count: FeedCount | null;
  countText: string | null;
  noPages: boolean | undefined;
  canEdit: boolean;
  canDelete: boolean;
  canAdminDelete: boolean;
  onDelete: (mode: FeedDeleteMode, trigger: HTMLElement | null) => void;
  onNextUnread: () => void;
  /** Back to the list on a narrow screen, where only one of them shows. */
  onBack: () => void;
}

const Kbd = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded border border-b-2 bg-background px-[5px] font-mono text-xs text-muted-foreground">{children}</kbd>
);

const HELP = [
  { keys: ['n'], label: () => m['feeds.reader.help_next']() },
  { keys: ['j', 'k'], label: () => m['feeds.reader.help_step']() },
  { keys: ['Space'], label: () => m['feeds.reader.help_space']() },
  { keys: ['c'], label: () => m['feeds.reader.help_change']() },
  { keys: ['m'], label: () => m['feeds.reader.help_unread']() },
  { keys: ['v'], label: () => m['feeds.reader.help_open']() },
  { keys: ['Esc'], label: () => m['feeds.reader.help_close']() },
];

/** What the right pane says about the feed while no page is open. */
export function FeedCover({ feed, clauses, count, countText, noPages, canEdit, canDelete, canAdminDelete, onDelete, onNextUnread, onBack }: FeedCoverProps) {
  const exactZero = isExactZero(count);

  return (
    <>
      <div className="sticky top-0 z-[3] flex border-b bg-background px-2 py-1.5 min-[46rem]:hidden">
        <Button type="button" variant="ghost" size="sm" className="h-9" onClick={onBack}>
          <ArrowLeft className="size-4" />
          {m['feeds.reader.back_to_list']()}
        </Button>
      </div>
      <div className="mx-auto max-w-[44rem] px-4 py-5 min-[46rem]:px-8 min-[46rem]:py-14">
        <h1 className="text-[26px] leading-[1.35] font-semibold [overflow-wrap:anywhere]">{feed.name}</h1>
        {feed.description && (
          <p className="mt-1.5 text-sm leading-normal whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{feed.description}</p>
        )}
        <FeedDefinitionPanel
          definition={feed.definition}
          visibility={feed.visibility}
          audience={feed.audience}
          notification={feed.slack ? slackSummaryText(feed.slack) : m['feeds.notify.cover_none']()}
        />
        <div className="mb-3 empty:mb-0">
          <FeedDegradedNote definition={feed.definition} clauses={clauses} roleConditionsUnavailable={feed.degraded?.roleConditionsUnavailable} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {count && count.count > 0 && (
            <Button type="button" size="sm" onClick={onNextUnread}>
              {m['feeds.reader.read_unread']({ count: countText ?? '' })}
              <span className="max-[46rem]:hidden">
                <Kbd>n</Kbd>
              </span>
            </Button>
          )}
          {count && count.count === 0 && count.truncated && <span className="text-sm text-muted-foreground">{countText}</span>}
          {exactZero && noPages === false && (
            <span className="mr-2 inline-flex items-center gap-1.5 text-sm font-semibold text-primary">
              <CheckCheck className="size-4" aria-hidden />
              {m['feeds.reader.empty_unread_all_read']()}
            </span>
          )}
          <Button asChild variant="outline" size="sm">
            <Link href={`/_feeds/${feed.id}/notify`}>
              <Bell className="size-4" />
              {m['feeds.notify.title']()}
            </Link>
          </Button>
          {canEdit && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/_feeds/${feed.id}/edit`}>
                <Pencil className="size-4" />
                {m['feeds.view.edit']()}
              </Link>
            </Button>
          )}
          {canDelete && (
            <Button type="button" variant="outline" size="sm" onClick={(event) => onDelete('owner', event.currentTarget)}>
              <Trash2 className="size-4" />
              {m['feeds.view.delete']()}
            </Button>
          )}
          {canAdminDelete && (
            <Button type="button" variant="outline" size="sm" onClick={(event) => onDelete('admin', event.currentTarget)}>
              <Trash2 className="size-4" />
              {m['feeds.view.admin_delete']()}
            </Button>
          )}
        </div>
        <ul className="mt-8 hidden gap-[9px] text-[13px] text-muted-foreground min-[46rem]:grid">
          {HELP.map(({ keys, label }) => (
            <li key={keys.join()} className="flex items-center gap-1.5">
              {keys.map((key) => (
                <Kbd key={key}>{key}</Kbd>
              ))}
              <span>{label()}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

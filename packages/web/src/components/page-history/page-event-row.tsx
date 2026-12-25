import type {
  PageAccessFollowCause,
  PageAccessInheritedFrom,
  PageHistoryAccessPolicyChange,
  PageHistoryAccessPolicyTrigger,
  PageHistoryEventRow as PageHistoryEvent,
  PageHistoryPayloadByKind,
  PrincipalNames,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

import { GrantChip } from '@/components/grant-chip';
import { PageDisplayUserBadge } from '@/components/page-display-user-badge';
import { UserAvatar } from '@/components/user-avatar';
import { formatDateTime, formatHistoryDate } from '@/lib/date-utils';
import { grantLabel } from '@/lib/grant-label';
import { levelLabel, NO_PRINCIPAL_NAMES, principalLabel } from '@/lib/page-access-labels';

interface PageEventRowProps {
  event: PageHistoryEvent;
  principalNames?: PrincipalNames;
}

type Binding = PageHistoryAccessPolicyChange['before']['bindings'][number];

const keyOf = (binding: Binding) => `${binding.principalType}:${binding.principalId}`;

/**
 * A side's level in words. A user can be denied with an explicit none, so a user a side does not bind reads as not set;
 * a Role or the link holder is never stored at none, so one a side does not bind holds none there, as in the access panel.
 */
const sideLabel = (binding: Binding | undefined, principalType: string): string =>
  binding ? levelLabel(binding.level) : principalType === 'user' ? m['page_history.detail_access_absent']() : levelLabel('none');

/** Each principal whose level or presence differs between the two sides, in words. */
function accessChanges(change: PageHistoryAccessPolicyChange, names: PrincipalNames): string[] {
  const before = new Map(change.before.bindings.map((binding) => [keyOf(binding), binding]));
  const after = new Map(change.after.bindings.map((binding) => [keyOf(binding), binding]));
  const keys = [...new Set([...before.keys(), ...after.keys()])];
  return keys.flatMap((key) => {
    const from = before.get(key);
    const to = after.get(key);
    if (from && to && from.level === to.level) return [];
    const binding = (from ?? to) as Binding;
    return [
      m['page_history.detail_access_change']({
        principal: principalLabel(binding, names),
        from: sideLabel(from, binding.principalType),
        to: sideLabel(to, binding.principalType),
      }),
    ];
  });
}

/** What a re-pointed Page follows now, in words: an anchor by a path the reader may read, or the wiki's default. */
function followTarget(change: PageHistoryAccessPolicyChange | undefined): string {
  const source: PageAccessInheritedFrom | null | undefined = change?.after.inheritedFrom;
  if (!source) return m['page_history.detail_access_follow_target_unknown']();
  if (source.kind === 'root') return m['page_history.detail_access_follow_target_root']();
  return source.path === null
    ? m['page_history.detail_access_follow_target_hidden']()
    : m['page_history.detail_access_follow_target_page']({ path: source.path });
}

/** Why a Page came to follow another policy, and what it follows now, in one sentence. */
function followText(cause: PageAccessFollowCause, trigger: PageHistoryAccessPolicyTrigger | undefined, target: string): string | null {
  if (cause === 'recovery') return m['page_history.detail_access_follow_recovery']({ target });
  if (trigger?.kind === 'self') {
    if (cause === 'move') return m['page_history.detail_access_follow_move_self']({ target });
    if (cause === 'trash') return m['page_history.detail_access_follow_trash_self']({ target });
    if (cause === 'restore') return m['page_history.detail_access_follow_restore_self']({ target });
  }
  if (!trigger || trigger.kind === 'self') {
    return cause === 'move' || cause === 'trash' || cause === 'restore' ? m['page_history.detail_access_follow_moved_unnamed']({ target }) : null;
  }
  const name =
    trigger.path === null
      ? m['page_history.detail_access_follow_trigger_hidden']()
      : m['page_history.detail_access_follow_trigger_page']({ path: trigger.path });
  switch (cause) {
    case 'install':
      return m['page_history.detail_access_follow_install']({ trigger: name, target });
    case 'remove':
      return m['page_history.detail_access_follow_remove']({ trigger: name, target });
    case 'move':
      return m['page_history.detail_access_follow_move']({ trigger: name, target });
    case 'trash':
      return m['page_history.detail_access_follow_trash']({ trigger: name, target });
    case 'restore':
      return m['page_history.detail_access_follow_restore']({ trigger: name, target });
  }
}

const isFollow = (event: PageHistoryEvent): boolean =>
  event.kind === 'access_policy_changed' && (event.payload as { action?: unknown } | null)?.action === 'follow';

function eventMessage(event: PageHistoryEvent) {
  switch (event.kind) {
    case 'page_created':
      return m['page_history.event_page_created']();
    case 'page_renamed':
      return m['page_history.event_page_renamed']();
    case 'visibility_changed':
      return m['page_history.event_visibility_changed']();
    case 'page_trashed':
      return m['page_history.event_page_trashed']();
    case 'page_restored':
      return m['page_history.event_page_restored']();
    case 'draft_published':
      return m['page_history.event_draft_published']();
    case 'access_policy_changed':
      return isFollow(event) ? m['page_history.event_access_policy_followed']() : m['page_history.event_access_policy_changed']();
  }
}

interface TextEventDetail {
  kind: 'text';
  text: string;
  title: string;
  redirectCreated?: boolean;
}

interface VisibilityEventDetail {
  kind: 'visibility';
  fromGrant: number;
  toGrant: number;
  title: string;
}

type EventDetail = TextEventDetail | VisibilityEventDetail;

function eventDetail(event: PageHistoryEvent): EventDetail | null {
  if (event.payload == null || typeof event.payload !== 'object' || Array.isArray(event.payload)) return null;

  switch (event.kind) {
    case 'page_created':
    case 'draft_published':
      return null;
    case 'page_renamed': {
      const payload = event.payload as Partial<PageHistoryPayloadByKind['page_renamed']>;
      if (typeof payload.fromPath !== 'string' || typeof payload.toPath !== 'string' || typeof payload.redirectCreated !== 'boolean') {
        return null;
      }
      const text = m['page_history.detail_renamed']({ fromPath: payload.fromPath, toPath: payload.toPath });
      return { kind: 'text', text, title: text, redirectCreated: payload.redirectCreated };
    }
    case 'visibility_changed': {
      const payload = event.payload as Partial<PageHistoryPayloadByKind['visibility_changed']>;
      if (typeof payload.fromGrant !== 'number' || typeof payload.toGrant !== 'number') return null;
      const fromGrant = grantLabel(payload.fromGrant);
      const toGrant = grantLabel(payload.toGrant);
      if (fromGrant == null || toGrant == null) return null;
      const text = m['page_history.detail_visibility']({ fromGrant, toGrant });
      return { kind: 'visibility', fromGrant: payload.fromGrant, toGrant: payload.toGrant, title: text };
    }
    case 'page_trashed': {
      const payload = event.payload as Partial<PageHistoryPayloadByKind['page_trashed']>;
      if (typeof payload.fromPath !== 'string' || typeof payload.toPath !== 'string') return null;
      // The trash path is an internal storage location, not a useful destination for readers.
      const text = m['page_history.detail_trashed']({ path: payload.fromPath });
      return { kind: 'text', text, title: text };
    }
    case 'page_restored': {
      const payload = event.payload as Partial<PageHistoryPayloadByKind['page_restored']>;
      if (typeof payload.fromPath !== 'string' || typeof payload.toPath !== 'string') return null;
      const text = m['page_history.detail_restored']({ path: payload.toPath });
      return { kind: 'text', text, title: text };
    }
    case 'access_policy_changed': {
      const payload = event.payload as Partial<PageHistoryPayloadByKind['access_policy_changed']> & { cause?: unknown };
      if (payload.action === 'follow') {
        const cause = payload.cause as PageAccessFollowCause;
        // A cause this client does not know yet shows only the row's heading.
        // A path label carries its own spacing in Japanese, so a sentence that opens with one is trimmed.
        const text = followText(cause, event.accessPolicyTrigger, followTarget(event.accessPolicyChange))?.trim() ?? null;
        return text === null ? null : { kind: 'text', text, title: text };
      }
      const text =
        payload.action === 'install'
          ? m['page_history.detail_access_policy_install']()
          : payload.action === 'replace'
            ? m['page_history.detail_access_policy_replace']()
            : payload.action === 'remove'
              ? m['page_history.detail_access_policy_remove']()
              : null;
      return text === null ? null : { kind: 'text', text, title: text };
    }
  }
}

export function PageEventRow({ event, principalNames = NO_PRINCIPAL_NAMES }: PageEventRowProps) {
  const unknownName = m['page_history.unknown_user']();
  const detail = eventDetail(event);
  const changes = event.kind === 'access_policy_changed' && event.accessPolicyChange ? accessChanges(event.accessPolicyChange, principalNames) : [];

  return (
    <tr className="border-t text-xs text-muted-foreground">
      {/* Separate empty selection cells preserve the radio lanes through audit-only rows. */}
      <td className="px-3 py-2 text-center" />
      <td className="px-3 py-2 text-center" />
      <td className="min-w-0 px-3 py-2">
        <div className="flex w-0 min-w-full items-center gap-2 whitespace-nowrap">
          {event.actor ? (
            <PageDisplayUserBadge user={event.actor} />
          ) : (
            <>
              <UserAvatar user={{ name: unknownName, username: 'unknown-user', image: null }} size="xs" />
              <span className="shrink-0">{unknownName}</span>
            </>
          )}
          <span className="shrink-0">{eventMessage(event)}</span>
          {event.subtree && (
            <span className="rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">{m['page_history.subtree_badge']()}</span>
          )}
          {detail != null && (
            <span data-testid="event-detail" className="flex min-w-0 flex-1 items-center gap-2" title={detail.title}>
              {detail.kind === 'visibility' ? (
                <>
                  <GrantChip grant={detail.fromGrant} publicTreatment="muted" />
                  <span aria-hidden="true">→</span>
                  <GrantChip grant={detail.toGrant} publicTreatment="muted" />
                </>
              ) : (
                <span data-testid="event-detail-text" className="min-w-0 truncate whitespace-nowrap" title={detail.title}>
                  {detail.text}
                </span>
              )}
              {detail.kind === 'text' && detail.redirectCreated && (
                <span className="shrink-0 rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  {m['page_history.redirect_badge']()}
                </span>
              )}
            </span>
          )}
        </div>
        {changes.length > 0 && (
          <ul data-testid="access-policy-changes" className="mt-1 space-y-0.5 pl-8">
            {changes.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className="px-3 py-2">
        <span title={formatDateTime(event.occurredAt)}>{formatHistoryDate(event.occurredAt)}</span>
      </td>
      <td className="px-3 py-2" />
    </tr>
  );
}

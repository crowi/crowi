import type { AccessChangeCommand } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';

/**
 * How a permission-change proposal is named, and its times. The notification bell uses this and is on every page, so
 * the words only the review screen needs stay in `access-change-plan-view`.
 */

export type PlanKind = AccessChangeCommand['kind'];

const dateLocale = (): string => (getLocale() === 'ja' ? 'ja-JP' : 'en-US');

/** The reader's local time: "today 1:18" for the current calendar day, else date and time (with the year when it differs). */
export function formatPlanTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const locale = dateLocale();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return m['access_plan.time_today']({ time: date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }) });
  return date.toLocaleString(locale, {
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export interface PlanSubject {
  kind: PlanKind;
  /** `null` for a page the reader may not read. */
  path: string | null;
  roleName: string | null;
  userName: string | null;
}

export function planTitle(subject: PlanSubject | null, tense: 'title' | 'done' = 'title'): string {
  if (!subject) return m['access_plan.title_generic']();
  const path = subject.path ?? m['access_plan.unreadable_page']();
  const role = subject.roleName ?? m['access_plan.unknown_role']();
  const user = subject.userName ?? m['access_plan.unknown_user']();
  const done = tense === 'done';
  switch (subject.kind) {
    case 'page-policy.replace':
      return done ? m['access_plan.done_page_replace']({ path }) : m['access_plan.title_page_replace']({ path });
    case 'page-policy.inherit':
      return done ? m['access_plan.done_page_inherit']({ path }) : m['access_plan.title_page_inherit']({ path });
    case 'role.create':
      return done ? m['access_plan.done_role_create']({ role }) : m['access_plan.title_role_create']({ role });
    case 'role.update':
      return done ? m['access_plan.done_role_update']({ role }) : m['access_plan.title_role_update']({ role });
    case 'role.delete':
      return done ? m['access_plan.done_role_delete']({ role }) : m['access_plan.title_role_delete']({ role });
    case 'membership.add':
      return done ? m['access_plan.done_membership_add']({ user, role }) : m['access_plan.title_membership_add']({ user, role });
    case 'membership.remove':
      return done ? m['access_plan.done_membership_remove']({ user, role }) : m['access_plan.title_membership_remove']({ user, role });
  }
}

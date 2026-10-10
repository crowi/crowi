import { fetchAdminUsers } from './use-admin-users';
import { fetchUserList } from './use-user-list';

/** A user as the picker shows it. `email` is present only where the source may expose it. */
export type PickerUser = { _id: string; name: string; username: string; email?: string | null; image?: string | null };

/** One page of a source's unfiltered list, and the cursor of the next page (null on the last). */
export type PickerUserPage = { users: PickerUser[]; next: number | null };

/**
 * Where a user picker searches and resolves users. Neither list can look a user up by id, so ids are resolved by
 * walking `listPage` from `firstCursor`.
 */
export interface UserSource {
  /** Separates the cached searches and resolutions of different sources. */
  key: string;
  /** Whether `search` also matches email addresses, which the search field's hint then mentions. */
  matchesEmail: boolean;
  search: (q: string, limit: number) => Promise<PickerUser[]>;
  firstCursor: number;
  listPage: (cursor: number) => Promise<PickerUserPage>;
}

const LIST_PAGE_SIZE = 100;

/** The admin user list: every account in any status, matched on name, username and email. Admin only. */
export const adminUserSource: UserSource = {
  key: 'admin-users',
  matchesEmail: true,
  search: async (q, limit) => (await fetchAdminUsers({ q, limit })).users,
  firstCursor: 1,
  listPage: async (page) => {
    const body = await fetchAdminUsers({ page, limit: LIST_PAGE_SIZE });
    return { users: body.users, next: body.pager.next ?? null };
  },
};

/** The member directory every signed-in user can read: active users only, matched on name and username, no email. */
export const memberDirectorySource: UserSource = {
  key: 'member-directory',
  matchesEmail: false,
  search: async (q, limit) => (await fetchUserList({ q, limit, offset: 0 })).users,
  firstCursor: 0,
  listPage: async (offset) => {
    const body = await fetchUserList({ limit: LIST_PAGE_SIZE, offset });
    return { users: body.users, next: body.pager.next ?? null };
  },
};

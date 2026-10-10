import { fetchAdminUsers } from './use-admin-users';
import { fetchUserList } from './use-user-list';

/** A user as the picker shows it. `email` is present only where the source may expose it. */
export type PickerUser = { _id: string; name: string; username: string; email?: string | null; image?: string | null };

/** Where a user picker searches for users. */
export interface UserSource {
  /** Separates the cached searches of different sources. */
  key: string;
  /** Whether `search` also matches email addresses, which the search field's hint then mentions. */
  matchesEmail: boolean;
  search: (q: string, limit: number) => Promise<PickerUser[]>;
}

/** The admin user list: every account in any status, matched on name, username and email. Admin only. */
export const adminUserSource: UserSource = {
  key: 'admin-users',
  matchesEmail: true,
  search: async (q, limit) => (await fetchAdminUsers({ q, limit })).users,
};

/** The member directory every signed-in user can read: active users only, matched on name and username, no email. */
export const memberDirectorySource: UserSource = {
  key: 'member-directory',
  matchesEmail: false,
  search: async (q, limit) => (await fetchUserList({ q, limit, offset: 0 })).users,
};

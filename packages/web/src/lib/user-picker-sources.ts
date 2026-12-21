import { UserStatusEnum } from '@crowi/api-contract';
import { adminUsersKeys, fetchAdminUsers } from './use-admin-users';
import { fetchUserList } from './use-user-list';

/** A user as the picker shows it. `email` is present only where the source may expose it. */
export type PickerUser = { _id: string; name: string; username: string; email?: string | null; image?: string | null; deleted?: true };

/** Where a user picker searches for users. */
export interface UserSource {
  /** The prefix of this source's cached reads, separating them from other sources' and placing them where their data's invalidation reaches. */
  queryKey: readonly unknown[];
  /** Whether `search` also matches email addresses, which the search field's hint then mentions. */
  matchesEmail: boolean;
  search: (q: string, limit: number) => Promise<PickerUser[]>;
  /** Every user the source has when there are few enough to list at once; `null` when the source is to be searched instead. */
  listAll?: () => Promise<PickerUser[] | null>;
}

/** The admin user list: every account in any status, matched on name, username and email. Admin only. */
export const adminUserSource: UserSource = {
  queryKey: [...adminUsersKeys.all, 'picker'],
  matchesEmail: true,
  search: async (q, limit) => (await fetchAdminUsers({ q, limit })).users,
};

/** Up to this many active users are listed at once; a larger wiki is searched instead. */
const LIST_ALL_LIMIT = 200;
const LIST_PAGE_SIZE = 100;

/** The admin user list's active accounts, matched on name, username and email. Admin only. */
export const activeAdminUserSource: UserSource = {
  queryKey: [...adminUsersKeys.all, 'picker', 'active'],
  matchesEmail: true,
  search: async (q, limit) => (await fetchAdminUsers({ q, status: UserStatusEnum.ACTIVE, limit })).users,
  listAll: async () => {
    const users: PickerUser[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const body = await fetchAdminUsers({ status: UserStatusEnum.ACTIVE, page, limit: LIST_PAGE_SIZE });
      if (body.pager.total > LIST_ALL_LIMIT) return null;
      users.push(...body.users);
      page = body.pager.next;
    }
    return users;
  },
};

/** The member directory every signed-in user can read: active users only, matched on name and username, no email. */
export const memberDirectorySource: UserSource = {
  queryKey: ['user-picker', 'member-directory'],
  matchesEmail: false,
  search: async (q, limit) => (await fetchUserList({ q, limit, offset: 0 })).users,
};

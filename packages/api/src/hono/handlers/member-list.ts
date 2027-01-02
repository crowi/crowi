import type { ListUsersRequest, ListUsersResponse, UserListItem } from '@crowi/api-contract';

import type { ListMembers } from 'src/service/member-list';

// Stored values are passed through as they are (the public schema is stricter than legacy rows), so the
// registration side narrows to the published type only at the 200 `c.json`.
type MemberListItemJson = Omit<UserListItem, 'username' | 'name' | 'image'> & {
  username?: string | null;
  name?: string | null;
  image: string | null;
};

export type MemberListBody = Omit<ListUsersResponse, 'users'> & { users: MemberListItemJson[] };

// Failures are deliberately not caught here: the registration keeps one try/catch around this call and the
// `c.json` serialization, so a failure in either lands on the same 500.
export const handleMemberList = async (input: ListUsersRequest, listMembers: ListMembers): Promise<MemberListBody> => {
  const { rows, total, pager } = await listMembers({ q: input.q, limit: input.limit, offset: input.offset });
  return {
    users: rows.map((row) => ({ _id: row.id, username: row.username, name: row.name, image: row.image ?? null })),
    pager,
    total,
  };
};

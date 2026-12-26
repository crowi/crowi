import type { UserPagesResponse } from '@crowi/api-contract';

import { toPageListRowResponse } from 'src/util/page-list-response';
import type { ListUserPages, UserPageListInput } from 'src/service/user-page-list';

export const USER_NOT_FOUND_BODY = {
  error: { code: 'USER_NOT_FOUND' as const, message: 'User not found' as const },
};

export type UserPageListHttpResult = { status: 200; body: UserPagesResponse } | { status: 404; body: typeof USER_NOT_FOUND_BODY };

// Failures are deliberately not caught here: the registration keeps one try/catch around this call and the
// `c.json` serialization, so a failure in either lands on the same 500.
export const handleUserPageList = async (input: UserPageListInput, list: ListUserPages): Promise<UserPageListHttpResult> => {
  const result = await list(input);
  if (result.kind === 'user-not-found') return { status: 404, body: USER_NOT_FOUND_BODY };
  return { status: 200, body: { pages: result.rows.map(toPageListRowResponse), pager: result.pager, total: result.total } };
};

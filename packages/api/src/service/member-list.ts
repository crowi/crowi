import type { MemberListPage, MemberListRepository } from 'src/repository/member-list-repository';
import { pagerByTotal } from 'src/util/pagination';

export type MemberListInput = Readonly<{
  q?: string;
  limit: number;
  offset: number;
}>;

export type MemberListResult = MemberListPage &
  Readonly<{
    pager: Readonly<{ prev: number | null; next: number | null; offset: number }>;
  }>;

export type ListMembers = (input: MemberListInput) => Promise<MemberListResult>;

export const createMemberListService =
  (deps: Readonly<{ members: Pick<MemberListRepository, 'searchActive'> }>): ListMembers =>
  async ({ q, limit, offset }) => {
    const trimmed = q?.trim();
    const { rows, total } = await deps.members.searchActive({ ...(trimmed ? { q: trimmed } : {}), limit, offset });
    return {
      rows,
      total,
      pager: pagerByTotal({ offset, limit, total }),
    };
  };

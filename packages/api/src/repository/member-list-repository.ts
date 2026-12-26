export type MemberListRow = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  image?: string | null;
}>;

/** `q` is already trimmed and non-empty when present; `limit` / `offset` are validated numbers. */
export type MemberListSearch = Readonly<{
  q?: string;
  limit: number;
  offset: number;
}>;

/** `total` counts every active member the search matches, not just the rows of this window. */
export type MemberListPage = Readonly<{
  rows: readonly MemberListRow[];
  total: number;
}>;

export type MemberListRepository = Readonly<{
  /** Active members whose username or name contains `q` (literal, case-insensitive), by name then username. */
  searchActive: (input: MemberListSearch) => Promise<MemberListPage>;
}>;

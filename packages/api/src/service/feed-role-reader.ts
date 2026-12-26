/** The Role reads a feed needs, free of the storage behind them. */
export type FeedRoleActor = Readonly<{ actorId: string; hasRolesReadScope: boolean }>;
export type FeedVisibleRole = Readonly<{ id: string; name: string }>;
/** The Roles one reader may select, in name then id order. `available` is false when role conditions cannot be evaluated. */
export type FeedRoleCatalog = Readonly<{ available: boolean; roles: readonly FeedVisibleRole[] }>;
export type FeedRoleReader = Readonly<{
  readCatalog(actor: FeedRoleActor): Promise<FeedRoleCatalog>;
  /** The active Roles `userId` is an explicit member of, read afresh on every call; empty when Roles cannot be used. */
  readViewerRoleIds(userId: string): Promise<readonly string[]>;
  /** Member user ids of each id given, an empty list included. Callers pass only ids taken from a catalog. */
  readMembers(roleIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
}>;

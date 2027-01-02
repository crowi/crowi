export type FeedRemoteDecision = 'none' | 'apply' | 'notice';

/**
 * What an edit screen does with a copy of the feed that arrived while it was open. Only a higher version counts:
 * an equal one is what the form already shows, and a lower one is a cached copy from before a save.
 */
export function decideRemoteFeed({
  remote,
  baseVersion,
  dirty,
}: {
  remote: { version: number } | null | undefined;
  baseVersion: number;
  dirty: boolean;
}): FeedRemoteDecision {
  if (!remote || remote.version <= baseVersion) return 'none';
  return dirty ? 'notice' : 'apply';
}

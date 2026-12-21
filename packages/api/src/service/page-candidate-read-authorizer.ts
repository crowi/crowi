export type PageReadCandidate = Readonly<{ pageId: string }>;

/** Keeps the candidates `actorId` may read, as the very objects given, in their order. Empty input resolves nothing. */
export type PageCandidateReadAuthorizer<C extends PageReadCandidate> = Readonly<{
  authorizeCandidates: (actorId: string, candidates: readonly C[]) => Promise<readonly C[]>;
}>;

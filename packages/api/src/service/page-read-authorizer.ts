export type PageReadInput = Readonly<{
  pageId: string;
  actorId: string;
  deniedRead?: 'forbidden';
}>;

export type AuthorizedPageRead = Readonly<{ pageId: string }>;

export type PageReadResult<T extends AuthorizedPageRead = AuthorizedPageRead> =
  | Readonly<{ kind: 'hidden' }>
  | Readonly<{ kind: 'forbidden' }>
  | (Readonly<{ kind: 'allowed' }> & T);

/** Unexpected failures (database, authorization internals) reject; only the three outcomes above are values. */
export type PageReadAuthorizer<T extends AuthorizedPageRead = AuthorizedPageRead> = (input: PageReadInput) => Promise<PageReadResult<T>>;

export type RelatedPageReadGate = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'allowed'; pageId: string }>;

/**
 * The one gate every related read (viewers, watch state, likers, comments) goes through. Hidden, forbidden and a
 * failed authorization all answer the same "not found", as `loadGrantedPage` did. Only the authorizer await is
 * caught: a failure after authorization must reach the route's own error handling.
 */
export const authorizeRelatedPageRead = async (
  authorizer: PageReadAuthorizer,
  input: Pick<PageReadInput, 'pageId' | 'actorId'>,
): Promise<RelatedPageReadGate> => {
  let result: Awaited<ReturnType<PageReadAuthorizer>>;
  try {
    result = await authorizer({ pageId: input.pageId, actorId: input.actorId });
  } catch {
    return { kind: 'hidden' };
  }
  return result.kind === 'allowed' ? { kind: 'allowed', pageId: result.pageId } : { kind: 'hidden' };
};

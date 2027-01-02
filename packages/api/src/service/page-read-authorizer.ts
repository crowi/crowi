import type { PageCallerAccess } from '@crowi/api-contract';

import type { CallerAccessCredential } from 'src/service/page-caller-access';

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
export type PageReadAuthorizer<T extends AuthorizedPageRead = AuthorizedPageRead, I = PageReadInput> = (input: I) => Promise<PageReadResult<T>>;

/** What a direct view names: a Page by id, or the live Page at a path and, optionally, one of its Revisions. */
export type PageViewTarget =
  | Readonly<{ kind: 'id'; pageId: string; revisionId?: string | null }>
  | Readonly<{ kind: 'path'; path: string; revisionId: string | null }>;
export type PageViewReadInput = Readonly<{ target: PageViewTarget; actorId: string; deniedRead: 'forbidden' }>;
export type PageViewReadScope = AuthorizedPageRead;
/** The caller's access to the Page a view scope was issued for; null when it cannot be told. */
export type ReadPageViewCallerAccess = (
  scope: Readonly<{ kind: 'allowed' }> & PageViewReadScope,
  credential: CallerAccessCredential,
) => Promise<PageCallerAccess | null>;

const NOT_GRANTED_MESSAGE = 'Page is not granted for the user';
const NOT_FOUND_MESSAGE = 'Page not found';
const NOT_FOUND_NAME = 'Crowi:Page:NotFound';

/** The two refusals a direct read throws as errors; anything else is not classified (null). */
export const classifyPageReadError = (error: unknown): 'hidden' | 'forbidden' | null => {
  const { message, name } = (error ?? {}) as { message?: unknown; name?: unknown };
  if (message === NOT_GRANTED_MESSAGE) return 'forbidden';
  if (message === NOT_FOUND_MESSAGE || name === NOT_FOUND_NAME) return 'hidden';
  return null;
};

export type RelatedPageReadGate = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'allowed'; pageId: string }>;

/** The scope a relation write (like, unlike) is authorized under: the Page it allowed, for that write only. */
export type PageMutationReadScope = AuthorizedPageRead & Readonly<{ purpose: 'relation-write' }>;

/**
 * The one authorizer await shared by every related read and write. Hidden, forbidden and a failed authorization all
 * answer hidden; only the authorizer await is caught, so a failure after authorization reaches the route's own error
 * handling. An allowed result is returned as it is: a scope is never rebuilt.
 */
export const authorizeRelatedPageScope = async <T extends AuthorizedPageRead>(
  authorizer: PageReadAuthorizer<T>,
  input: Pick<PageReadInput, 'pageId' | 'actorId'>,
): Promise<Readonly<{ kind: 'hidden' }> | (Readonly<{ kind: 'allowed' }> & T)> => {
  let result: PageReadResult<T>;
  try {
    result = await authorizer({ pageId: input.pageId, actorId: input.actorId });
  } catch {
    return { kind: 'hidden' };
  }
  return result.kind === 'allowed' ? result : { kind: 'hidden' };
};

/**
 * The one gate every related read (viewers, watch state, likers, comments) goes through. Hidden, forbidden and a
 * failed authorization all answer the same "not found", as `loadGrantedPage` did.
 */
export const authorizeRelatedPageRead = async (
  authorizer: PageReadAuthorizer,
  input: Pick<PageReadInput, 'pageId' | 'actorId'>,
): Promise<RelatedPageReadGate> => {
  const gate = await authorizeRelatedPageScope(authorizer, input);
  return gate.kind === 'allowed' ? { kind: 'allowed', pageId: gate.pageId } : { kind: 'hidden' };
};

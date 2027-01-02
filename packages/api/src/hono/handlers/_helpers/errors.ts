import { type Feed, type FeedKeywordUnavailableCode, PAGE_OPERATION_REQUIREMENTS, type PageWriteNotGrantedError } from '@crowi/api-contract';
import type { DirectPageReadOptions } from 'src/models/page';

/**
 * Literal-typed error bodies reused across Hono handlers.
 *
 * Each constant matches the corresponding schema in
 * `@crowi/api-contract` (`InternalServerErrorSchema`,
 * `AuthenticationRequiredErrorSchema`, `InvalidPageIdErrorSchema`).
 * Centralising them keeps the literal narrowing in one place — bare
 * object literals lose the `as const` narrowing and trip the schemas'
 * literal checks at the `c.json` typed-response boundary.
 *
 * Resource-specific bodies used by a single handler file
 * (`INVALID_CREDENTIALS_BODY` etc.) stay in that file.
 */

export const INTERNAL_ERROR_BODY = {
  error: { code: 'INTERNAL_ERROR' as const, message: 'Internal server error' as const },
};

/** The one 404 of every feed route: an unknown feed and a feed the caller may not see read the same. */
export const FEED_NOT_FOUND_BODY = {
  error: { code: 'NOT_FOUND' as const, message: 'Feed not found' as const },
};

export const FEED_FORBIDDEN_BODY = {
  error: { code: 'FORBIDDEN' as const, message: 'Only the feed owner can modify this feed' as const },
};

export const feedVersionConflictBody = (feed: Feed) => ({
  error: { code: 'FEED_VERSION_CONFLICT' as const, message: 'The feed has been updated since it was read', details: { feed } },
});

export const FEED_NOTIFICATION_UNAVAILABLE_BODY = {
  error: {
    code: 'SERVICE_UNAVAILABLE' as const,
    feature: 'feed-notification' as const,
    message: 'Feed notifications cannot be sent right now.' as const,
  },
};

export const FEED_UNAVAILABLE_BODY = {
  error: {
    code: 'SERVICE_UNAVAILABLE' as const,
    feature: 'feed',
    message:
      'Feed evaluation is unavailable. Try again. If the problem persists, contact an administrator to check the search engine and inspect search work with crowi-admin rebuild search-work.' as const,
  },
};

/** `FEED_UNAVAILABLE_BODY`, naming why a `text` condition could not be served when that was the cause. */
export const feedUnavailableBody = (keywordUnavailableCode?: FeedKeywordUnavailableCode) =>
  keywordUnavailableCode ? { error: { ...FEED_UNAVAILABLE_BODY.error, keywordUnavailableCode } } : FEED_UNAVAILABLE_BODY;

export const AUTH_REQUIRED_BODY = {
  error: { code: 'AUTHENTICATION_REQUIRED' as const, message: 'Authentication is required' as const },
};

export const USER_NOT_FOUND_BODY = {
  error: { code: 'USER_NOT_FOUND' as const, message: 'User not found' as const },
};

/** `USER_NOT_FOUND` for a token-driven flow, where the account the token names has since disappeared. */
export const USER_NO_LONGER_EXISTS_BODY = {
  error: { code: 'USER_NOT_FOUND' as const, message: 'User no longer exists' },
};

export const IDEMPOTENCY_KEY_REQUIRED_BODY = {
  error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' },
};

/**
 * `InvalidPageIdErrorSchema` envelope. The schema's `message` is a free
 * `z.string()` (not a literal) so callers can override; the default
 * matches the legacy ts-rest era message verbatim.
 */
export const INVALID_PAGE_ID_BODY = {
  error: { code: 'INVALID_PAGE_ID' as const, message: 'Invalid page_id' as const },
};

/**
 * `PageNotFoundErrorSchema` envelope. Used as the existence-leak guard
 * 404 — handlers collapse grant-denied (`PAGE_NOT_GRANTED`) into this
 * response so the caller cannot tell whether a page exists.
 */
export const PAGE_NOT_FOUND_BODY = {
  error: { code: 'PAGE_NOT_FOUND' as const, message: 'Page not found' as const },
};

/** A live Page the caller may not read, answered by the direct reads. Fixed text only, naming nothing about the Page. */
export const PAGE_NOT_GRANTED_BODY = {
  error: { code: 'PAGE_NOT_GRANTED' as const, message: 'Page is not granted for the user' as const },
};

/**
 * Read options for the direct page reads (`GET /pages`, `GET /pages/section`): a live Page the caller may not read
 * answers 403 rather than hiding behind a 404, because it occupies its path whether or not it is shown.
 */
export const DIRECT_READ = { deniedRead: 'forbidden' } as const satisfies DirectPageReadOptions;

/**
 * `PageWriteNotGrantedErrorSchema` envelope: a caller who can read a Page was refused an edit. Fixed text only — no
 * page, actor or policy detail — so it reveals nothing the caller could not already observe.
 */
export const PAGE_WRITE_NOT_GRANTED_BODY: PageWriteNotGrantedError = {
  error: {
    code: 'PAGE_NOT_GRANTED',
    message: 'Page is not granted for the user',
    details: { requiredLevel: PAGE_OPERATION_REQUIREMENTS.editContent.level },
  },
};

/**
 * Factory for the generic `INVALID_REQUEST` envelope. Used when the
 * request fails a handler-level invariant that the Zod schema cannot
 * express (e.g. a query-parameter combination that is individually
 * valid but conflicts as a whole).
 */
export const invalidRequestBody = (message: string) => ({
  error: { code: 'INVALID_REQUEST' as const, message },
});

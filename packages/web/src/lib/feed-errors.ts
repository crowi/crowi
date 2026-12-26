import * as m from '@paraglide/messages.js';
import { isRoleConditionsUnavailable, keywordFailureMessage } from './feed-definition';
import { FeedUnavailableError, FeedValidationError } from './use-feeds';

/** The message of a feed or a listing that could not be read; the server's own text is never shown. */
export function feedLoadErrorMessage(error: Error): string {
  if (error instanceof FeedValidationError && isRoleConditionsUnavailable(error.fieldErrors)) return m['feeds.view.degraded_role_legacy']();
  if (!(error instanceof FeedUnavailableError)) return m['feeds.list.error']();
  return keywordFailureMessage(error.keywordUnavailableCode) ?? m['feeds.view.timeout']();
}

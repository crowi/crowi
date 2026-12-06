import Debug from 'debug';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { getPageAuthorizationService } from 'src/service/page-authorization';

const debug = Debug('crowi:util:notification-recipients');

/**
 * The candidates who may read `pageId`, judged by the authorization facade against the Page as it is stored now.
 *
 * Creating a notification row also forwards it to every notifier driver, and a send cannot be taken back, so
 * the audience is narrowed here, before any row exists, rather than at delivery. Failing to decide (the Page
 * is gone, the read or the facade throws) yields nobody: the alternative is to notify, which discloses that
 * the Page had activity to someone who may not be allowed to know.
 *
 * One facade call covers every candidate, so the cost does not grow with the audience.
 */
export async function selectReadableRecipients(
  crowi: Crowi,
  pageId: Types.ObjectId | string,
  candidateIds: readonly Types.ObjectId[],
): Promise<Types.ObjectId[]> {
  if (candidateIds.length === 0) return [];
  try {
    const page = await crowi.model('Page').findById(pageId).lean().exec();
    if (!page) {
      debug('no recipients: page %s no longer exists', String(pageId));
      return [];
    }
    const { allowed } = await getPageAuthorizationService(crowi).filterRecipients(page, candidateIds);
    return allowed;
  } catch (err: unknown) {
    debug('no recipients: authorization for page %s failed: %s', String(pageId), err instanceof Error ? err.message : String(err));
    return [];
  }
}

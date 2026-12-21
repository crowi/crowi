import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { MongooseBookmarkCandidateStorage } from 'src/repository/mongoose/bookmark-repository';
import type { BookmarkCandidate } from 'src/repository/bookmark-repository';
import { authorizeCandidatePagesRead } from 'src/service/page-authorization-read';
import type { PageCandidateReadAuthorizer } from 'src/service/page-candidate-read-authorizer';

/**
 * Decides, for one actor, which stored bookmarks' Pages may be read: one batch over the candidates' own documents, and
 * a mark on each candidate the repository then completes. The candidates come back as the very objects given.
 */
export const createBookmarkCandidateReadAuthorizer = (
  crowi: Crowi,
  storage: MongooseBookmarkCandidateStorage,
): PageCandidateReadAuthorizer<BookmarkCandidate> => ({
  authorizeCandidates: async (actorId, candidates) => {
    if (candidates.length === 0) return [];
    const pages = candidates.map((candidate) => storage.getPage(candidate));
    const decisions = await authorizeCandidatePagesRead(crowi, pages, new Types.ObjectId(actorId));
    return candidates.filter((candidate) => {
      if (decisions.get(candidate.pageId) !== 'allow') return false;
      storage.markAuthorized(candidate);
      return true;
    });
  },
});

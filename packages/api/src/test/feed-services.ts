import type { SearchDriver } from '@crowi/plugin-api';
import { createFeedRoleReader } from 'src/adapters/mongoose/feed-role-reader';
import { createFeedSearchViewer, createPageListAccessAuthorizer, createPageListReadAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';
import { createMongooseFeedNotificationRepository } from 'src/repository/mongoose/feed-notification-repository';
import { createMongooseFeedRepository } from 'src/repository/mongoose/feed-repository';
import { createMongooseLikeRepository } from 'src/repository/mongoose/like-repository';
import { createMongoosePageReadRepository } from 'src/repository/mongoose/page-read-repository';
import type { PageRepository } from 'src/repository/page-repository';
import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';
import { createMongooseRevisionRepository } from 'src/repository/mongoose/revision-repository';
import { createMongooseSeenRepository } from 'src/repository/mongoose/seen-repository';
import { createMongooseUserRepository } from 'src/repository/mongoose/user-repository';
import { createFeedServices } from 'src/service/feed';
import { createFeedChangeSignal } from 'src/service/feed-change-signal';
import { requireRevisionReaderSnapshot } from 'src/service/page-access/revision-reachability';
import { crowi } from 'src/test/setup';

export { asModelAuthority, withSearchDriver } from 'src/test/reader-fixtures';

/** The feed services as the route registration wires them: `pages` and `access` share one repository instance. */
export const buildFeedServices = (
  getDriver: () => SearchDriver | null = () => crowi.getSearcher(),
  wrapPages: <P extends PageRepository>(pages: P) => P = (pages) => pages,
) => {
  const pages = wrapPages(createMongoosePageRepository(crowi.model('Page'), crowi));
  return createFeedServices({
    feeds: createMongooseFeedRepository(crowi.model('Feed')),
    pages,
    users: createMongooseUserRepository(crowi.model('User')),
    authorizer: createPageListReadAuthorizer(crowi),
    access: createPageListAccessAuthorizer(crowi, pages.listStorage),
    relations: { likes: createMongooseLikeRepository(crowi.model('Like')), seen: createMongooseSeenRepository(crowi.model('Seen')) },
    roleReader: createFeedRoleReader(crowi),
    reads: createMongoosePageReadRepository(crowi.model('PageRead'), crowi.model('PageReadBaseline')),
    revisions: createMongooseRevisionRepository(crowi.model('Revision'), () => requireRevisionReaderSnapshot(crowi)),
    search: { getDriver, resolveViewer: createFeedSearchViewer() },
    signal: createFeedChangeSignal(crowi),
    feedNotifications: createMongooseFeedNotificationRepository(crowi.model('FeedNotification')),
  });
};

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
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { resetCutover, withCutoverSnapshot } from 'src/test/cutover-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';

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

/** Run `fn` with the policy model as the request authority, then back to the shipped state. */
export const asModelAuthority = async <T>(fn: () => Promise<T>): Promise<T> => {
  await enableArmsForTest('model-authority');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  try {
    return await withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  } finally {
    setRequestAuthorityForTests(crowi, null);
    await resetCutover(crowi);
    await resetArmsForTest();
  }
};

/** Run `fn` with `driver` (or none) as the active search driver, then restore the registry. */
export const withSearchDriver = async <T>(driver: Partial<SearchDriver> | null, fn: () => Promise<T>): Promise<T> => {
  const original = crowi.pluginRegistries;
  crowi.pluginRegistries = { ...(original ?? ({} as never)), active: { ...original?.active, search: driver } } as never;
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries = original;
  }
};

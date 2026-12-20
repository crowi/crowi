import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { PageReadAuthorizer } from 'src/service/page-read-authorizer';

const NOT_GRANTED_MESSAGE = 'Page is not granted for the user';
const NOT_FOUND_MESSAGE = 'Page not found';
const NOT_FOUND_NAME = 'Crowi:Page:NotFound';

/**
 * Wraps the authorized by-id read; the decision, populate and error mapping all stay in
 * `Page.findPageByIdAndGrantedUser`, this only classifies what it throws.
 */
export const createPageReadAuthorizer = (crowi: Crowi): PageReadAuthorizer => {
  const Page = crowi.model('Page');
  return async ({ pageId, actorId, deniedRead }) => {
    try {
      const page = await Page.findPageByIdAndGrantedUser(pageId, { _id: new Types.ObjectId(actorId) }, deniedRead === undefined ? {} : { deniedRead });
      return { kind: 'allowed', pageId: page._id.toHexString() };
    } catch (err) {
      const error = err as { message?: unknown; name?: unknown };
      if (error.message === NOT_GRANTED_MESSAGE) return { kind: 'forbidden' };
      if (error.message === NOT_FOUND_MESSAGE || error.name === NOT_FOUND_NAME) return { kind: 'hidden' };
      throw err;
    }
  };
};

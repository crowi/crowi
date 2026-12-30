import { getPageSectionRoute, PAGE_OPERATION_REQUIREMENTS } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { sliceSection } from 'src/renderer/heading-sections';
import { isValidObjectId } from 'src/util/object-id';
import { isPopulatedRevision } from 'src/util/page-response';
import { actorFromUser } from 'src/util/ts-rest-helpers';

import type { CrowiRouteApp } from '../app';
import { applyScope } from '../middleware/require-scope';

import { DIRECT_READ, INTERNAL_ERROR_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { PAGE_NOT_GRANTED_BODY } from './page-hierarchy-responses';

const debug = Debug('crowi:hono:handlers:page-section');

const SECTION_NOT_FOUND_BODY = {
  error: { code: 'PAGE_SECTION_NOT_FOUND' as const, message: 'Section not found' as const },
};

const CONTENT_TYPE_UNSUPPORTED_BODY = {
  error: { code: 'PAGE_CONTENT_TYPE_UNSUPPORTED' as const, message: 'Sections are not available for artifact (HTML) pages' as const },
};

/**
 * GET /pages/section — the markdown of one toc section. Authorization is `GET /pages`' own: the same two lookups with
 * the same arguments, so every page reference answers the same 200 / 403 / 404 as the full read. Rides the
 * `/pages/*` JWT apply the revision handler installs.
 */
export const registerPageSectionRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const Page = crowi.model('Page');

  applyScope(app, getPageSectionRoute, PAGE_OPERATION_REQUIREMENTS.readContent.scope);

  return app.openapi(getPageSectionRoute, async (c) => {
    const user = c.get('user');
    const { path, page_id, revision_id, anchor } = c.req.valid('query');

    if (!path && !page_id) {
      return c.json(PAGE_NOT_FOUND_BODY, 404);
    }
    // Answering with the latest body instead would pass it off as the requested revision.
    if ((revision_id && !isValidObjectId(revision_id)) || (page_id && !isValidObjectId(page_id))) {
      return c.json(PAGE_NOT_FOUND_BODY, 404);
    }

    try {
      const page = page_id
        ? await Page.findPageByIdAndGrantedUser(page_id, user, DIRECT_READ, revision_id || null)
        : await Page.findPage(path as string, user, revision_id || null, false, DIRECT_READ);

      if (!page || !isPopulatedRevision(page.revision)) {
        return c.json(PAGE_NOT_FOUND_BODY, 404);
      }
      const revision = page.revision;
      if ((revision.contentType ?? 'markdown') !== 'markdown') {
        return c.json(CONTENT_TYPE_UNSUPPORTED_BODY, 422);
      }

      const located = await crowi.getRenderer().locateHeadings(revision.body, { actor: actorFromUser(user) });
      const section = sliceSection(located, anchor);
      if (!section) {
        return c.json(SECTION_NOT_FOUND_BODY, 404);
      }

      return c.json(
        {
          section: {
            pageId: page._id.toString(),
            path: page.path,
            revisionId: revision._id.toString(),
            anchorId: section.anchorId,
            level: section.level,
            text: section.text,
            body: section.body,
          },
        },
        200,
      );
    } catch (err) {
      const error = err as Error;
      debug('Error reading page section:', error.message);

      if (error.message === 'Page not found' || error.name === 'Crowi:Page:NotFound') {
        return c.json(PAGE_NOT_FOUND_BODY, 404);
      }
      if (error.message === 'Page is not granted for the user') {
        return c.json(PAGE_NOT_GRANTED_BODY, 403);
      }
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};

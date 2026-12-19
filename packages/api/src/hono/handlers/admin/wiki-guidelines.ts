/**
 * `PUT /admin/wiki-guidelines` — save the wiki's page-organization guidelines.
 *
 * A blank text or one identical to the built-in default is stored as an empty
 * string (which `resolveWikiGuidelines` reads as "default"), so an untouched
 * default is never frozen as custom. `saveConfigValue` is used rather than
 * `deleteConfig`: it propagates a Mongo failure and leaves memory untouched,
 * whereas the delete path swallows failures and would answer 200 with the old
 * text still stored.
 */
import { updateWikiGuidelinesRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { DEFAULT_WIKI_GUIDELINES, resolveWikiGuidelines, WIKI_GUIDELINES_CONFIG_KEY } from 'src/util/wiki-guidelines';

import type { CrowiHonoBindings } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:wiki-guidelines');

export const registerAdminWikiGuidelinesRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  app.use('/admin/wiki-guidelines/*', createJwtAdminRequired(crowi));
  app.use('/admin/wiki-guidelines', createJwtAdminRequired(crowi));

  return app.openapi(updateWikiGuidelinesRoute, async (c) => {
    const { guidelines } = c.req.valid('json');
    const trimmed = guidelines.trim();
    const value = trimmed === '' || trimmed === DEFAULT_WIKI_GUIDELINES.trim() ? '' : guidelines;

    try {
      await crowi.getConfigService().saveConfigValue('crowi', WIKI_GUIDELINES_CONFIG_KEY, value);
    } catch (err) {
      debug('Error saving wiki guidelines:', (err as Error).message);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }

    return c.json(resolveWikiGuidelines(crowi), 200);
  });
};

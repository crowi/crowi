/**
 * `GET /wiki-guidelines` — the wiki's page-organization guidelines.
 * Wiki-wide setting, so no page-level authorization: `createJwtAuth` plus the
 * `pages:read` scope is the whole gate.
 */
import { getWikiGuidelinesRoute } from '@crowi/api-contract';

import type Crowi from 'src/crowi';
import { resolveWikiGuidelines } from 'src/util/wiki-guidelines';

import type { CrowiRouteApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

export const registerWikiGuidelinesRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  app.use('/wiki-guidelines', createJwtAuth(crowi));
  applyScope(app, getWikiGuidelinesRoute, 'pages:read');

  return app.openapi(getWikiGuidelinesRoute, (c) => c.json(resolveWikiGuidelines(crowi), 200));
};

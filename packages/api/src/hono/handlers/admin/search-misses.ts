/**
 * `/admin/search-misses` — recording of searches:
 *
 *   GET    /admin/search-misses          — settings and the stored record count
 *   PUT    /admin/search-misses          — partial update of the settings
 *   GET    /admin/search-misses/queries  — recorded queries, grouped
 *   DELETE /admin/search-misses/queries  — delete every record
 *
 * Mongo errors can quote stored values, so responses and logs carry none of
 * them: the client gets the generic 500 body and debug gets the error name.
 */
import { adminSearchMissRoutes } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import {
  countSearchRecords,
  deleteSearchRecords,
  readSearchQueryGroups,
  rescheduleSearchRecordsExpiry,
  resolveSearchRecordingSettings,
  SEARCH_RECORDING_ENABLED_KEY,
  SEARCH_RECORDING_RETENTION_DAYS_KEY,
} from 'src/service/search-miss-recording';

import type { CrowiHonoBindings } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:search-misses');

const logFailure = (operation: string, err: unknown) => debug('%s failed: %s', operation, (err as Error).name);

export const registerAdminSearchMissRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  app.use('/admin/search-misses/*', createJwtAdminRequired(crowi));
  app.use('/admin/search-misses', createJwtAdminRequired(crowi));

  const readSettings = async () => ({ ...resolveSearchRecordingSettings(crowi), storedCount: await countSearchRecords(crowi) });

  return app
    .openapi(adminSearchMissRoutes.getSearchMissSettingsRoute, async (c) => {
      try {
        return c.json(await readSettings(), 200);
      } catch (err) {
        logFailure('Reading the settings', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminSearchMissRoutes.updateSearchMissSettingsRoute, async (c) => {
      const { enabled, retentionDays } = c.req.valid('json');
      try {
        const configService = crowi.getConfigService();
        if (enabled !== undefined) await configService.saveConfigValue('crowi', SEARCH_RECORDING_ENABLED_KEY, enabled);
        if (retentionDays !== undefined) {
          await configService.saveConfigValue('crowi', SEARCH_RECORDING_RETENTION_DAYS_KEY, retentionDays);
          // Saved first: a failure here leaves the new period stored, and saving it again retries.
          await rescheduleSearchRecordsExpiry(crowi, resolveSearchRecordingSettings(crowi).retentionDays);
        }
        return c.json(await readSettings(), 200);
      } catch (err) {
        logFailure('Saving the settings', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminSearchMissRoutes.listSearchMissQueryGroupsRoute, async (c) => {
      const { zeroOnly, limit } = c.req.valid('query');
      try {
        const { groups, truncated } = await readSearchQueryGroups(crowi, { zeroResultOnly: zeroOnly, limit });
        const data = groups.map((group) => ({ query: group.query, count: group.count, lastAt: group.lastAt.toISOString() }));
        return c.json({ meta: { groups: data.length, truncated }, data }, 200);
      } catch (err) {
        logFailure('Listing queries', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminSearchMissRoutes.deleteSearchMissQueriesRoute, async (c) => {
      try {
        return c.json({ deleted: await deleteSearchRecords(crowi) }, 200);
      } catch (err) {
        logFailure('Deleting records', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};

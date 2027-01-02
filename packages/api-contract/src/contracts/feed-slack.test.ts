import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClient } from '../client';
import { feedSlackRoutes } from './feed-slack';

describe('feed Slack route contract', () => {
  it('lists the one route', () => {
    assert.deepEqual(
      Object.values(feedSlackRoutes).map((route) => ({
        method: route.method,
        path: route.path,
        security: route.security,
        statuses: Object.keys(route.responses).map(Number).sort(),
      })),
      [{ method: 'get', path: '/feeds/{id}/notify/slack/channels', security: [{ bearerAuth: [] }], statuses: [200, 401, 403, 404, 500] }],
    );
  });

  it('is on the typed client', async () => {
    const requested: string[] = [];
    const client = createClient('http://api.test', {
      fetch: (async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });

    await client.feeds[':id'].notify.slack.channels.$get({ param: { id: 'f1' } });

    assert.deepEqual(requested, ['http://api.test/feeds/f1/notify/slack/channels']);
  });
});

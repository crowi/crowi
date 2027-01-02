import { FeedRateLimitedErrorSchema } from '@crowi/api-contract';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

import { FEED_PREVIEW_RATE_LIMIT } from './feed';

const definition = { schemaVersion: 1, match: [{ field: 'depth', max: 1 }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('feed preview rate limit', () => {
  it('admits one budget per window and spends none on a refused token', async () => {
    const { user, accessToken } = await createTestUser({ name: 'Feed Limited', username: 'feedLimited', email: 'feed-limited@example.com' });
    const feedsOnly = createJwtUtil(crowi).signOauthAccessToken({ user, scopes: ['feeds:read'], clientId: 'crowi-cli' });
    const preview = (token: string) => request(app).post('/api/feeds/preview').set(authHeaders(token)).send({ definition });
    const batched = async (count: number, token: string) => {
      const responses: request.Response[] = [];
      for (let sent = 0; sent < count; sent += 20) {
        responses.push(...(await Promise.all(Array.from({ length: Math.min(20, count - sent) }, () => preview(token)))));
      }
      return responses;
    };
    // The limiter keys on `floor(now / window)`; with the clock held, every request below falls in one window.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const refused = await batched(FEED_PREVIEW_RATE_LIMIT + 1, feedsOnly);
      expect(refused.every((res) => res.status === 403)).toBe(true);

      const responses = await batched(2 * FEED_PREVIEW_RATE_LIMIT + 1, accessToken);
      expect(responses.filter((res) => res.status === 200)).toHaveLength(FEED_PREVIEW_RATE_LIMIT);
      const limited = responses.filter((res) => res.status === 429);
      expect(limited).toHaveLength(FEED_PREVIEW_RATE_LIMIT + 1);
      expect(FeedRateLimitedErrorSchema.safeParse(limited[0].body).success).toBe(true);
      expect(limited[0].body.error.details.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(limited[0].headers['retry-after']).toBe(String(limited[0].body.error.details.retryAfterSeconds));
    } finally {
      clock.mockRestore();
    }
  });
});

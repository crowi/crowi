import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { DEFAULT_WIKI_GUIDELINES } from 'src/util/wiki-guidelines';
import request from 'supertest';

describe('GET /api/wiki-guidelines', () => {
  let readToken: string;
  let attachmentsOnlyToken: string;

  beforeAll(async () => {
    const { user } = await createTestUser({ name: 'Guidelines Reader', username: 'guidelinesReader', email: 'guidelines-reader@example.com' });
    const jwt = createJwtUtil(crowi);
    readToken = jwt.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
    attachmentsOnlyToken = jwt.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['attachments:read'], clientId: 'crowi-cli' });
  });

  it('returns the effective guidelines to a pages:read token', async () => {
    const res = await request(app).get('/api/wiki-guidelines').set(authHeaders(readToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ guidelines: DEFAULT_WIKI_GUIDELINES, source: 'default' });
  });

  it('403 INSUFFICIENT_SCOPE without pages:read', async () => {
    const res = await request(app).get('/api/wiki-guidelines').set(authHeaders(attachmentsOnlyToken));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('401 without credentials', async () => {
    const res = await request(app).get('/api/wiki-guidelines');
    expect(res.status).toBe(401);
  });
});

import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

describe('attachment-existence: an unreadable attachment cannot be told from a missing one', () => {
  const PAGE_PATH = '/attachment-existence/secret';
  let ownerToken: string;
  let otherToken: string;
  let attachmentId: string;

  const bufferParser = (response: NodeJS.ReadableStream, callback: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => callback(null, Buffer.concat(chunks)));
    response.on('error', (err) => callback(err, Buffer.alloc(0)));
  };

  beforeAll(async () => {
    const [owner, other] = await Promise.all([
      createTestUser({ name: 'Exist Owner', username: 'attachExistOwner', email: 'attach-exist-owner@example.com' }),
      createTestUser({ name: 'Exist Other', username: 'attachExistOther', email: 'attach-exist-other@example.com' }),
    ]);
    ownerToken = owner.accessToken;
    otherToken = other.accessToken;

    const page = await createPageViaApi(ownerToken, PAGE_PATH, '# secret', 4 /* GRANT_OWNER */);
    const upload = await request(app)
      .post(`/api/pages/${page._id}/attachments`)
      .set(bearerAuthHeaders(ownerToken))
      .attach('file', Buffer.from('secret bytes'), { filename: 'secret.txt', contentType: 'text/plain' });
    expect(upload.status).toBe(200);
    attachmentId = upload.body.attachment._id;
  });

  afterAll(async () => {
    await Promise.all([
      crowi.model('Page').deleteMany({ path: PAGE_PATH }),
      crowi.model('Revision').deleteMany({ path: PAGE_PATH }),
      crowi.model('Attachment').deleteMany({ _id: attachmentId }),
    ]);
  });

  const fetchAsOther = async (id: string, suffix: string) => {
    const res = await request(app).get(`/api/attachments/${id}${suffix}`).set(bearerAuthHeaders(otherToken)).buffer(true).parse(bufferParser);
    return { status: res.status, contentType: res.headers['content-type'], body: (res.body as Buffer).toString('base64') };
  };

  it('answers an unreadable attachment exactly as a missing one on every delivery route', async () => {
    const missingId = new Types.ObjectId().toString();
    for (const suffix of ['', '/original', '/download']) {
      const missing = await fetchAsOther(missingId, suffix);
      expect({ suffix, status: missing.status }).toEqual({ suffix, status: suffix === '/download' ? 404 : 200 });
      expect({ suffix, ...(await fetchAsOther(attachmentId, suffix)) }).toEqual({ suffix, ...missing });
    }
  });
});

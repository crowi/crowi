import { createImportTrialCollector, IMPORT_LIMITS, type ImportSink } from '@crowi/import-contract';

import { RetainedBudget } from './budget';
import type { AttachmentMeta } from './client';
import { ConfluenceClient } from './client';
import { classifyDownloadLocation, downloadAttachment, KnownSecrets } from './files';
import { CONFLUENCE_OBSERVATION } from './observation';
import { CLOUD, EMAIL, fakeCloud, fileResponse, type Override, redirectResponse, SIGNATURE, statusResponse, TOKEN } from './test-fixtures';

const attachment: AttachmentMeta = {
  id: '200',
  pageId: '103',
  version: 2,
  filename: 'file 200.bin',
  fileSize: 12,
  mediaType: null,
  fileId: null,
  authorId: null,
  createdAt: null,
};
const BYTES = Buffer.from('bytes of 200');
const SITE_PATH = '/wiki/download/attachments/103/file%20200.bin';

const classify = (location: string) => classifyDownloadLocation(new URL(location, CLOUD), CLOUD, '103', 'file 200.bin');

describe('the destinations', () => {
  test.each<[string, ReturnType<typeof classify>]>([
    [SITE_PATH, { type: 'site' }],
    ['https://api.media.atlassian.com/file/1', { type: 'media' }],
    ['https://cdn.atlassian.com/x', { type: 'atlassian' }],
    ['https://a.b.atl-paas.net/x', { type: 'atlassian' }],
    ['http://api.media.atlassian.com/x', { type: 'reject', field: 'location.scheme' }],
    ['https://u:p@api.media.atlassian.com/x', { type: 'reject', field: 'location.userinfo' }],
    ['https://api.media.atlassian.com:8443/x', { type: 'reject', field: 'location.port' }],
    ['https://203.0.113.5/x', { type: 'reject', field: 'location.host:ip' }],
    ['https://[2001:db8::1]/x', { type: 'reject', field: 'location.host:ip' }],
    ['https://other.atlassian.net/x', { type: 'reject', field: 'location.host:tenant' }],
    ['https://files.invalid/x', { type: 'reject', field: 'location.host:other' }],
    ['https://atlassian.com.invalid/x', { type: 'reject', field: 'location.host:other' }],
    ['https://api.media.atlassian.com./x', { type: 'reject', field: 'location.host:other' }],
    ['/wiki/download/attachments/104/file%20200.bin', { type: 'reject', field: 'location.path:site' }],
    ['/wiki/download/attachments/103/other.bin', { type: 'reject', field: 'location.path:site' }],
    ['/wiki/download/attachments/103/x/file%20200.bin', { type: 'reject', field: 'location.path:site' }],
    ['/wiki/rest/api/x', { type: 'reject', field: 'location.path:site' }],
  ])('judges %s', (location, expected) => {
    expect(classify(location)).toEqual(expected);
  });
});

function setup(override: Override) {
  const cloud = fakeCloud(undefined, override);
  const trial = createImportTrialCollector();
  trial.allowDeclarations();
  trial.declare(CONFLUENCE_OBSERVATION);
  const controller = new AbortController();
  const client = new ConfluenceClient({
    site: CLOUD,
    email: EMAIL,
    token: TOKEN,
    signal: controller.signal,
    limits: IMPORT_LIMITS,
    observe: trial.channel().observe,
    runtime: cloud.runtime,
  });
  const secrets = new KnownSecrets(new RetainedBudget(IMPORT_LIMITS.indexBudgetBytes));
  const received: Buffer[] = [];
  const sink = {
    blob: async (chunks: AsyncIterable<Uint8Array>) => {
      for await (const chunk of chunks) received.push(Buffer.from(chunk));
      const bytes = Buffer.concat(received);
      return { sha256: '0'.repeat(64), size: bytes.length };
    },
  } as unknown as ImportSink;
  const download = () => downloadAttachment({ client, secrets, sink, limits: IMPORT_LIMITS }, attachment);
  const media = () => cloud.calls.filter((call) => call.url.origin !== CLOUD);
  return { cloud, trial, secrets, download, media, controller, received: () => Buffer.concat(received).toString() };
}

const isDownload = (url: URL) => url.pathname.endsWith('/download');
const toMedia = `https://api.media.atlassian.com/file/200?token=${SIGNATURE}`;

describe('a download', () => {
  test.each<[string, string]>([
    ['the media host', toMedia],
    ['an allowed Atlassian host', `https://files.atl-paas.net/a?token=${SIGNATURE}`],
  ])('fetches from %s without the credentials', async (_name, location) => {
    const t = setup((url) => (isDownload(url) ? redirectResponse(location) : url.origin !== CLOUD ? fileResponse(BYTES) : undefined));
    await expect(t.download()).resolves.toMatchObject({ size: 12 });
    expect(t.media()[0].headers).toEqual({ 'Accept-Encoding': 'identity' });
    expect(t.secrets.holds(`x ${SIGNATURE} y`)).toBe(true);
    expect(t.received()).toBe('bytes of 200');
    expect(t.trial.snapshot().requests.map((r) => r.request)).toContain(location.includes('media') ? 'file.media' : 'file.atlassian');
  });

  test('takes the bytes of a same-site answer', async () => {
    const t = setup((url) => (isDownload(url) ? redirectResponse(SITE_PATH) : url.pathname === SITE_PATH ? fileResponse(BYTES) : undefined));
    await t.download();
    expect(t.media()).toEqual([]);
    expect(t.received()).toBe('bytes of 200');
  });

  test('follows the one redirect of the same-site path', async () => {
    const t = setup((url) =>
      isDownload(url)
        ? redirectResponse(SITE_PATH)
        : url.pathname === SITE_PATH
          ? redirectResponse(toMedia)
          : url.origin !== CLOUD
            ? fileResponse(BYTES)
            : undefined,
    );
    await t.download();
    expect(t.received()).toBe('bytes of 200');
    expect(t.media()[0].headers).not.toHaveProperty('Authorization');
  });

  test.each<[string, string, string]>([
    ['the version endpoint', 'https://files.invalid/x', 'attachments.download'],
    ['the same-site path', SITE_PATH, 'attachments.downloadSite'],
  ])('sends nothing to an unknown host given by %s', async (_name, location, request) => {
    const t = setup((url) =>
      isDownload(url) ? redirectResponse(location) : url.pathname === SITE_PATH ? redirectResponse('https://files.invalid/x') : undefined,
    );
    await expect(t.download()).rejects.toMatchObject({ code: 'import.source.read_failed' });
    expect(t.media()).toEqual([]);
    expect(t.trial.snapshot().shapes).toEqual([expect.objectContaining({ request, field: 'location.host:other', problem: 'format' })]);
    expect(JSON.stringify(t.trial.snapshot())).not.toContain('invalid/x');
  });

  test('does not follow a second redirect to the site', async () => {
    const t = setup((url) => (isDownload(url) ? redirectResponse(SITE_PATH) : url.pathname === SITE_PATH ? redirectResponse(SITE_PATH) : undefined));
    await expect(t.download()).rejects.toMatchObject({ code: 'import.source.read_failed' });
    expect(t.cloud.calls.filter((call) => call.url.pathname === SITE_PATH)).toHaveLength(1);
  });

  test.each([401, 403])('asks for the URL again once when the file answers %i', async (status) => {
    let fetched = 0;
    const t = setup((url) => {
      if (isDownload(url)) return redirectResponse(toMedia);
      if (url.origin === CLOUD) return undefined;
      fetched += 1;
      return fetched === 1 ? statusResponse(status) : fileResponse(BYTES);
    });
    await t.download();
    expect(t.cloud.calls.filter((call) => isDownload(call.url))).toHaveLength(2);
    expect(t.received()).toBe('bytes of 200');
  });

  test('gives up when the new URL is refused too', async () => {
    const t = setup((url) => (isDownload(url) ? redirectResponse(toMedia) : url.origin !== CLOUD ? statusResponse(403) : undefined));
    await expect(t.download()).rejects.toMatchObject({ code: 'import.source.read_failed' });
    expect(t.media()).toHaveLength(2);
  });

  test.each<[string, Override, string]>([
    ['a 404 of the version endpoint', (url) => (isDownload(url) ? statusResponse(404) : undefined), 'import.source.changed'],
    ['a 404 of the file', (url) => (url.origin !== CLOUD ? statusResponse(404) : undefined), 'import.source.read_failed'],
    ['another length', (url) => (url.origin !== CLOUD ? fileResponse(Buffer.from('short')) : undefined), 'import.source.read_failed'],
  ])('tells %s apart without a URL', async (_name, override, code) => {
    const t = setup(
      (url, call) => override(url, call) ?? (isDownload(url) ? redirectResponse(toMedia) : url.origin !== CLOUD ? fileResponse(BYTES) : undefined),
    );
    const error = await t.download().catch((thrown) => thrown);
    expect(error).toMatchObject({ code });
    expect(String(error.message) + String(error.stack)).not.toContain(SIGNATURE);
  });

  test('stops with the reason of an abort', async () => {
    const reason = new Error('stop');
    const t = setup((url) => {
      if (!isDownload(url)) return undefined;
      t.controller.abort(reason);
      return redirectResponse(toMedia);
    });
    await expect(t.download()).rejects.toBe(reason);
  });
});

describe('known secrets', () => {
  test('are found in any spelling and across chunks', async () => {
    const secrets = new KnownSecrets(new RetainedBudget(IMPORT_LIMITS.indexBudgetBytes));
    secrets.addSigned(new URL('https://files.invalid/a?token=ab%2Fcdefghij&version=1&name=photo.png'));
    for (const spelling of ['ab%2Fcdefghij', 'ab/cdefghij']) expect(secrets.holds(spelling)).toBe(true);
    expect(secrets.holds('photo.png version 1')).toBe(false);
    const chunks = async function* () {
      yield Buffer.from('xx ab/cde');
      yield Buffer.from('fghij yy');
    };
    const consume = async () => {
      for await (const _chunk of secrets.guard(chunks())) void _chunk;
    };
    await expect(consume()).rejects.toMatchObject({ code: 'import.source.credential_in_content' });
  });
});

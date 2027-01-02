import { type CimdClientId, parseCimdClientId } from './client-id';
import * as cimdFetch from './fetch';
import { CIMD_CACHE_MAX_ENTRIES, CIMD_CACHE_MAX_FRESHNESS_SEC, clearClientMetadataCache, getValidatedClientMetadata } from './metadata-cache';

const START = Date.parse('2026-01-01T00:00:00Z');
const targetOf = (n: number) => parseCimdClientId(`https://claude.ai/oauth/${n}.json`) as CimdClientId;
const target = targetOf(0);

const documentOf = ({ clientId }: CimdClientId, name = 'Claude') => ({
  client_id: clientId,
  client_name: name,
  redirect_uris: ['https://claude.ai/cb'],
  token_endpoint_auth_method: 'none',
});

describe('getValidatedClientMetadata', () => {
  let fetch: jest.SpyInstance<ReturnType<typeof cimdFetch.fetchClientMetadataDocument>, Parameters<typeof cimdFetch.fetchClientMetadataDocument>>;

  const serve = (headers: cimdFetch.CimdResponseHeaders, name?: string) =>
    fetch.mockImplementation(async (requested) => ({ kind: 'ok', document: documentOf(requested, name), headers }));
  const advance = (seconds: number) => jest.setSystemTime(Date.now() + seconds * 1000);
  const fetchesFor = async (requested = target) => {
    fetch.mockClear();
    const result = await getValidatedClientMetadata(requested);
    return { result, count: fetch.mock.calls.length, options: fetch.mock.calls[0]?.[1] };
  };
  const reset = () => {
    clearClientMetadataCache();
    jest.setSystemTime(START);
  };

  beforeEach(() => {
    // Only the clock is faked.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    fetch = jest.spyOn(cimdFetch, 'fetchClientMetadataDocument');
    reset();
  });
  afterEach(() => {
    jest.useRealTimers();
    clearClientMetadataCache();
  });

  it('follows HTTP freshness, revalidates with validators and never reuses an expired entry after a failure', async () => {
    serve({ 'cache-control': 'max-age=60' });
    expect((await fetchesFor()).count).toBe(1);
    advance(59);
    expect(await fetchesFor()).toMatchObject({ count: 0, result: { kind: 'ok', fetchedAt: new Date(START) } });
    advance(1);
    expect((await fetchesFor()).count).toBe(1);

    // `age` is subtracted, `expires` - `date` is the fallback, and the cap is 24 hours.
    const lifetimes: Array<[cimdFetch.CimdResponseHeaders, number]> = [
      [{ 'cache-control': 'public, max-age=100', age: '40' }, 60],
      [{ expires: new Date(START + 90_000).toUTCString(), date: new Date(START + 30_000).toUTCString() }, 60],
      [{ expires: new Date(START + 60_000).toUTCString() }, 60],
      [{ 'cache-control': 'max-age=999999' }, CIMD_CACHE_MAX_FRESHNESS_SEC],
    ];
    for (const [headers, seconds] of lifetimes) {
      reset();
      serve(headers);
      await fetchesFor();
      advance(seconds - 1);
      expect([headers, (await fetchesFor()).count]).toEqual([headers, 0]);
      advance(1);
      expect([headers, (await fetchesFor()).count]).toEqual([headers, 1]);
    }

    // Neither freshness nor a validator: nothing is stored.
    reset();
    serve({});
    await fetchesFor();
    expect(await fetchesFor()).toMatchObject({ count: 1, options: { validators: undefined } });

    // `no-store` stores nothing and drops what was there.
    reset();
    serve({ 'cache-control': 'max-age=0', etag: '"a"' });
    await fetchesFor();
    serve({ 'cache-control': 'no-store, max-age=60', etag: '"b"' });
    await fetchesFor();
    expect(await fetchesFor()).toMatchObject({ count: 1, options: { validators: undefined } });

    // A stale entry with a validator is revalidated; 304 keeps its metadata.
    reset();
    serve({ 'cache-control': 'no-cache', etag: '"a"' }, 'Original');
    await fetchesFor();
    advance(5);
    fetch.mockResolvedValue({ kind: 'not-modified', headers: { 'cache-control': 'max-age=60' } });
    expect(await fetchesFor()).toMatchObject({
      count: 1,
      options: { validators: { etag: '"a"' } },
      result: { kind: 'ok', metadata: { name: 'Original' }, fetchedAt: new Date(START + 5000) },
    });
    expect((await fetchesFor()).count).toBe(0);

    // A failed refetch neither returns nor keeps the old entry.
    const failures: Array<[Awaited<ReturnType<typeof cimdFetch.fetchClientMetadataDocument>>, string]> = [
      [{ kind: 'error', code: 'timeout' }, 'unavailable'],
      [{ kind: 'error', code: 'network' }, 'unavailable'],
      [{ kind: 'error', code: 'http-error', httpStatus: 503 }, 'unavailable'],
      [{ kind: 'error', code: 'http-error', httpStatus: 429 }, 'unavailable'],
      [{ kind: 'error', code: 'http-error', httpStatus: 404 }, 'invalid'],
      [{ kind: 'error', code: 'blocked' }, 'invalid'],
      [{ kind: 'error', code: 'redirect' }, 'invalid'],
      [{ kind: 'error', code: 'too-large' }, 'invalid'],
      [{ kind: 'error', code: 'bad-content' }, 'invalid'],
      [{ kind: 'ok', document: { client_id: 'other' }, headers: { 'cache-control': 'max-age=60' } }, 'invalid'],
    ];
    for (const [failure, kind] of failures) {
      reset();
      serve({ 'cache-control': 'max-age=1', etag: '"a"' });
      await fetchesFor();
      advance(2);
      fetch.mockResolvedValue(failure);
      expect([failure, (await fetchesFor()).result]).toEqual([failure, { kind }]);
      expect(await fetchesFor()).toMatchObject({ count: 1, options: { validators: undefined } });
    }

    // The oldest entry makes room for the one past the limit.
    reset();
    serve({ 'cache-control': 'max-age=60' });
    for (let n = 0; n <= CIMD_CACHE_MAX_ENTRIES; n += 1) await getValidatedClientMetadata(targetOf(n));
    expect((await fetchesFor(targetOf(1))).count).toBe(0);
    expect((await fetchesFor(targetOf(0))).count).toBe(1);
  });
});

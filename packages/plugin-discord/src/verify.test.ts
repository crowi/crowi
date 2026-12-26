import { fakeFetch, json, text, throws, timesOut } from './test/fake-fetch';
import { verifyDiscordClientCredentials } from './verify';

const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const CREDENTIALS = { clientId: 'client-id', clientSecret: 'client-secret' };

async function verify(answer: () => Response, credentials = CREDENTIALS, timeoutMs = 10_000) {
  const { fetch, requests } = fakeFetch({ [TOKEN_URL]: answer });
  const result = await verifyDiscordClientCredentials(credentials, { timeoutMs }, { fetch });
  return { result, requests };
}

describe('verifyDiscordClientCredentials', () => {
  it('sends one client credentials request and discards the token', async () => {
    const { result, requests } = await verify(json({ access_token: 'owner-token' }));

    expect(result).toStrictEqual({ status: 'ok' });
    // One request only: no retry and no revoke call.
    expect(requests).toEqual([
      {
        url: TOKEN_URL,
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`,
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials&scope=identify',
      },
    ]);
  });

  it.each([
    [10_000, 5_000],
    [3_000, 2_000],
    [500, 1],
  ])('turns a caller timeout of %i ms into a request timeout of %i ms', async (callerMs, requestMs) => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    try {
      await verify(json({ access_token: 'owner-token' }), CREDENTIALS, callerMs);

      expect(timeout.mock.calls).toEqual([[requestMs]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ['401', json({ error: 'invalid_client' }, 401), 'auth-failed'],
    ['400', json({ error: 'invalid_request' }, 400), 'unknown'],
    ['403', json({}, 403), 'unknown'],
    ['429', json({ retry_after: 1 }, 429), 'unreachable'],
    ['503', text('unavailable', 503), 'unreachable'],
    ['a network failure', throws(new TypeError('fetch failed')), 'unreachable'],
    ['a timeout', timesOut(), 'unreachable'],
    ['200 without a token', json({}), 'unknown'],
    ['200 that is not JSON', text('<html>'), 'unknown'],
  ])('classifies %s', async (_label, answer, reason) => {
    const { result, requests } = await verify(answer);

    expect(result).toStrictEqual({ status: 'failed', reason });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['client ID', { clientId: '', clientSecret: 'client-secret' }],
    ['client secret', { clientId: 'client-id', clientSecret: '' }],
  ])('fails without calling Discord when the %s is empty', async (_label, credentials) => {
    const { result, requests } = await verify(json({ access_token: 'owner-token' }), credentials);

    expect(result).toStrictEqual({ status: 'failed', reason: 'auth-failed' });
    expect(requests).toHaveLength(0);
  });
});

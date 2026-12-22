import { configureSlackClient, postUnfurls } from './slack-client';

const TOKEN = 'xoxb-test-token';

describe('postUnfurls', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: jest.Mock<Promise<Response>, Parameters<typeof fetch>>;

  const reply = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const unfurls = { 'https://wiki.example.test/a': { title: 'A', title_link: 'https://wiki.example.test/a', text: 'body' } };

  beforeEach(() => {
    fetchMock = jest.fn();
    // The WebClient keeps the `fetch` it saw when constructed, so swap it first.
    globalThis.fetch = fetchMock;
    configureSlackClient(TOKEN);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    configureSlackClient('');
  });

  it('sends chat.unfurl to Slack with the bot token', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true }));

    await postUnfurls({ channel: 'C1', ts: '123.456', unfurls });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://slack.com/api/chat.unfurl');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('channel')).toBe('C1');
    expect(body.get('ts')).toBe('123.456');
    expect(JSON.parse(body.get('unfurls') ?? '')).toEqual(unfurls);
  });

  it('throws with the Slack error code, without the token, when Slack refuses', async () => {
    fetchMock.mockResolvedValue(reply({ ok: false, error: 'cannot_unfurl_url' }));

    const error = await postUnfurls({ channel: 'C1', ts: '123.456', unfurls }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('cannot_unfurl_url');
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

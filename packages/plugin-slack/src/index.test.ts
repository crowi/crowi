import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import type { PluginContext } from '@crowi/plugin-api';
import slackPlugin, { SlackConfigSchema } from './index';
import { verifySlackSignature } from './signature';
import { buildManifest, eventsRequestUrl, unfurlDomain } from './manifest';
import {
  EXCERPT_MAX_CHARS,
  FOLDER_PAGE_COUNT_LIMIT,
  buildFolderAttachment,
  buildUnavailableAttachment,
  buildUnfurlAttachment,
  type ResolvedPage,
} from './unfurl';
import { extractPagePaths, isPageIdPath, isWebPageIdPath, pageIdFromPath } from './link-parse';
import { FOLDER_SCAN_BATCH_SIZE, handleSlackEvent, resolveFolderCount, resolvePage, type SlackPluginConfig } from './events';
import * as htmlPreview from './html-preview';
import * as slackClient from './slack-client';

const SIGNING_SECRET = 'test-signing-secret';
const BASE_URL = 'https://wiki.example.com';

/** Sign a raw body the way Slack does, for the signature/dispatcher tests. */
function sign(rawBody: string, timestamp: number): string {
  const base = `v0:${timestamp}:${rawBody}`;
  return `v0=${createHmac('sha256', SIGNING_SECRET).update(base).digest('hex')}`;
}

/**
 * Minimal PluginContext stub. Only `config()` + `log` are consulted by
 * the dispatcher on the url_verification / signature-reject paths; a
 * link_shared test overrides `model` and `pageAccess`.
 */
function stubCtx(config: SlackPluginConfig): PluginContext {
  return {
    config: <T>() => config as T,
    dependencyConfig: <T>() => ({}) as T,
    appInfo: () => ({ title: 'Crowi', baseUrl: BASE_URL }),
    setConfig: async () => undefined,
    pageMetadata: {
      get: async () => null,
      set: async () => undefined,
      remove: async () => undefined,
    },
    pageAccess: { isReadableByEveryone: async () => false },
    model: () => ({}),
    // `state` (hot-reload StateCell primitive) is never consulted by the
    // dispatcher paths under test — a cast no-op stub keeps the mock minimal.
    state: (() => ({ get: () => undefined, withValue: async () => undefined, set: () => undefined })) as unknown as PluginContext['state'],
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  };
}

describe('@crowi/plugin-slack plugin contract', () => {
  it('exports a CrowiPlugin with the expected name + version + section', () => {
    expect(slackPlugin.name).toBe('@crowi/plugin-slack');
    expect(slackPlugin.version).toBe('0.1.0-dev');
    expect(slackPlugin.adminPlacement?.section).toBe('platform');
    expect(typeof slackPlugin.registerRoutes).toBe('function');
    expect(typeof slackPlugin.reconfigure).toBe('function');
  });

  it('declares @sensitive secrets and an @action manifest field', () => {
    const shape = SlackConfigSchema.shape;
    expect(shape.botToken.description).toContain('@sensitive');
    expect(shape.signingSecret.description).toContain('@sensitive');
    expect(shape.manifest.description).toContain('@action "Generate Slack App manifest" POST /manifest');
  });

  it('ships localized manifest help linking to the Slack app creation page', () => {
    expect(slackPlugin.configI18n?.ja?.manifest?.description).toContain('https://api.slack.com/apps/');
    expect(slackPlugin.configI18n?.en?.manifest?.description).toContain('https://api.slack.com/apps/');
  });

  it('registers a feed digest driver and a channel directory for slack', () => {
    const ctx = stubCtx({ botToken: '', signingSecret: '' });
    const digests: string[] = [];
    const directories: string[] = [];

    slackPlugin.registerFeedDigest?.({ register: (target, driver) => digests.push(`${target}:${typeof driver.sendDigest}`) }, ctx);
    slackPlugin.registerFeedChannelDirectory?.({ register: (target, directory) => directories.push(`${target}:${typeof directory.listChannels}`) }, ctx);

    expect(digests).toEqual(['slack:function']);
    expect(directories).toEqual(['slack:function']);
  });

  // feature-plugin-capability-scoping: declares exactly the models it
  // reads (read-only) via ctx.model('Page') in events.ts.
  it('declares modelAccess for the models it reads via ctx.model()', () => {
    expect(slackPlugin.modelAccess).toEqual(['Page']);
  });
});

describe('verifySlackSignature', () => {
  const rawBody = JSON.stringify({ type: 'event_callback' });
  const now = 1_700_000_000;

  it('accepts a valid signature within the replay window', () => {
    const result = verifySlackSignature({
      signingSecret: SIGNING_SECRET,
      timestamp: String(now),
      rawBody,
      signature: sign(rawBody, now),
      nowSeconds: now,
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects an expired timestamp (older than ±5 minutes)', () => {
    const oldTs = now - 6 * 60;
    const result = verifySlackSignature({
      signingSecret: SIGNING_SECRET,
      timestamp: String(oldTs),
      rawBody,
      signature: sign(rawBody, oldTs),
      nowSeconds: now,
    });
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a tampered body (signature mismatch)', () => {
    const result = verifySlackSignature({
      signingSecret: SIGNING_SECRET,
      timestamp: String(now),
      rawBody: `${rawBody}tampered`,
      signature: sign(rawBody, now),
      nowSeconds: now,
    });
    expect(result).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects a wrong signing secret', () => {
    const result = verifySlackSignature({
      signingSecret: 'wrong-secret',
      timestamp: String(now),
      rawBody,
      signature: sign(rawBody, now),
      nowSeconds: now,
    });
    expect(result).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects missing headers', () => {
    const result = verifySlackSignature({ signingSecret: SIGNING_SECRET, timestamp: undefined, rawBody, signature: undefined, nowSeconds: now });
    expect(result).toEqual({ ok: false, reason: 'missing-headers' });
  });

  it('rejects when no signing secret is configured', () => {
    const result = verifySlackSignature({ signingSecret: '', timestamp: String(now), rawBody, signature: sign(rawBody, now), nowSeconds: now });
    expect(result).toEqual({ ok: false, reason: 'unconfigured' });
  });
});

describe('buildManifest', () => {
  const manifest = buildManifest({ baseUrl: BASE_URL, wikiName: 'Acme Wiki' });

  it('names the app after the wiki and describes the integration broadly', () => {
    expect(manifest.display_information.name).toBe('Acme Wiki');
    expect(manifest.display_information.description).toContain('Acme Wiki');
    expect(manifest.display_information.description).toContain('feed notifications');
    expect(manifest.display_information.description).not.toContain('to come');
  });

  it("truncates an over-long wiki name to Slack's 35-char name limit", () => {
    const m = buildManifest({ baseUrl: BASE_URL, wikiName: 'A'.repeat(50) });
    expect(m.display_information.name).toBe('A'.repeat(35));
    expect(m.display_information.name.length).toBeLessThanOrEqual(35);
    expect(m.display_information.description.length).toBeLessThanOrEqual(140);
  });

  it('points request_url at the namespaced /events route', () => {
    expect(manifest.settings.event_subscriptions.request_url).toBe('https://wiki.example.com/api/plugins/@crowi/plugin-slack/events');
    expect(eventsRequestUrl(BASE_URL)).toBe(manifest.settings.event_subscriptions.request_url);
  });

  it('subscribes to link_shared and registers the wiki host as an unfurl domain under features', () => {
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['link_shared']);
    // unfurl_domains lives under `features`, not `settings` (Slack rejects
    // it under settings as "Invalid additional property").
    expect(manifest.features.unfurl_domains).toEqual(['wiki.example.com']);
    expect((manifest.settings as Record<string, unknown>).unfurl_domains).toBeUndefined();
    expect(unfurlDomain(BASE_URL)).toBe('wiki.example.com');
  });

  it('declares a bot user (required for bot events + chat.unfurl)', () => {
    expect(manifest.features.bot_user.display_name).toBe('Acme Wiki');
    expect(manifest.features.bot_user.always_online).toBe(false);
  });

  it('requests least-privilege bot scopes only', () => {
    expect(manifest.oauth_config.scopes.bot).toEqual([
      'links:read',
      'links:write',
      'chat:write',
      'channels:read',
      'groups:read',
      'users:read',
      'users:read.email',
    ]);
    expect(manifest.oauth_config.scopes.bot).not.toContain('chat:write.public');
  });

  it('disables socket mode (HTTP Events API is used)', () => {
    expect(manifest.settings.socket_mode_enabled).toBe(false);
  });

  it('strips a trailing slash on the base URL', () => {
    expect(eventsRequestUrl('https://wiki.example.com/')).toBe('https://wiki.example.com/api/plugins/@crowi/plugin-slack/events');
  });
});

describe('buildUnfurlAttachment — rich card', () => {
  const url = 'https://wiki.example.com/team/handbook/onboarding';

  it('builds a rich card for a page everyone may read', () => {
    const page: ResolvedPage = {
      path: '/team/handbook/onboarding',
      body: 'Welcome to the team. This page covers onboarding.',
      contentType: 'markdown',
      updatedAtMs: 1_700_000_000_000,
    };
    const att = buildUnfurlAttachment(url, page);
    expect(att.title).toBe('onboarding');
    expect(att.title_link).toBe(url);
    expect(att.footer).toBe('/team/handbook/onboarding');
    expect(att.text).toContain('Welcome to the team');
    expect(att.ts).toBe('1700000000');
  });

  it('truncates a long body to an excerpt with an ellipsis', () => {
    const page: ResolvedPage = {
      path: '/long',
      body: 'x'.repeat(EXCERPT_MAX_CHARS + 500),
      contentType: 'markdown',
      updatedAtMs: null,
    };
    const att = buildUnfurlAttachment(url, page);
    expect(att.text?.endsWith('…')).toBe(true);
    expect((att.text ?? '').length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS + 1);
  });

  it('drops a half-formed <url|text> token when truncation lands inside it', () => {
    // Body fills to just before the cut, then a link whose converted
    // <https://…|docs> token straddles EXCERPT_MAX_CHARS so truncation
    // lands inside the token.
    const body = `${'a'.repeat(EXCERPT_MAX_CHARS - 15)} [docs](https://example.com/very/long/path/here)`;
    const att = buildUnfurlAttachment(url, { path: '/long', body, contentType: 'markdown', updatedAtMs: null });
    expect(att.text?.endsWith('…')).toBe(true);
    // No dangling, never-closed `<` left at the tail of the excerpt.
    expect(att.text).not.toMatch(/<[^>]*$/);
  });

  it('routes the excerpt through markdownToMrkdwn with baseUrl (relative links resolved)', () => {
    const page: ResolvedPage = {
      path: '/team/handbook/onboarding',
      body: '# Onboarding\n\nSee the [handbook](/team/handbook).',
      contentType: 'markdown',
      updatedAtMs: null,
    };
    const att = buildUnfurlAttachment(url, page, 'https://wiki.example.com');
    // The relative link resolving to an absolute Slack link proves the
    // excerpt was both converted AND given the baseUrl; the conversion
    // rules themselves are owned by mrkdwn.test.ts.
    expect(att.text).toContain('<https://wiki.example.com/team/handbook|handbook>');
  });

  it('omits the text field when the body converts to only whitespace', () => {
    const att = buildUnfurlAttachment(url, { path: '/blank', body: '   \n\n   ', contentType: 'markdown', updatedAtMs: null });
    expect(att.text).toBeUndefined();
  });
});

describe('buildUnavailableAttachment', () => {
  it('the unavailable card carries no page data', () => {
    const url = 'https://wiki.example.com/6a1f2c3d4e5f60718293a4b5';
    // Exact match: no `footer`, `ts` or `mrkdwn_in`, nothing but the posted URL.
    expect(buildUnavailableAttachment(url)).toStrictEqual({
      title: 'Crowi link',
      title_link: url,
      text: 'No preview available for this link.',
    });
  });
});

describe('everyone READのPageだけexcerpt、それ以外は無いPageと同じ扱い、grant値に依存しない', () => {
  const url = 'https://wiki.example.com/team/handbook';

  /** A ctx whose Page lookup returns `doc` and whose server decision is `readable`, recording what it was asked. */
  function resolvingCtx(doc: Record<string, unknown>, readable: boolean) {
    const asked: string[] = [];
    const ctx = {
      ...stubCtx({ botToken: '', signingSecret: SIGNING_SECRET }),
      pageAccess: {
        isReadableByEveryone: async (pageId: string) => {
          asked.push(pageId);
          return readable;
        },
      },
      model: () => ({ findOne: () => ({ populate: () => ({ lean: async () => doc }) }) }),
    } as PluginContext;
    return { ctx, asked };
  }

  const docWith = (grant: number) => ({
    _id: { toString: () => '6a1f2c3d4e5f60718293a4b5' },
    path: '/team/handbook',
    grant,
    updatedAt: null,
    revision: { body: 'handbook contents' },
  });

  it('resolvePage answers null for a page not everyone may read', async () => {
    // A legacy PUBLIC grant does not override a policy that denies READ.
    const { ctx, asked } = resolvingCtx(docWith(1), false);
    await expect(resolvePage(ctx, '/team/handbook')).resolves.toBeNull();
    expect(asked).toEqual(['6a1f2c3d4e5f60718293a4b5']);
  });

  it('builds the excerpt only for a Page the server says everyone may read, whatever its legacy grant', async () => {
    // A legacy OWNER Page whose policy gives everyone READ is shown in full.
    const owner = resolvingCtx(docWith(4), true);
    const shown = await resolvePage(owner.ctx, '/team/handbook');
    expect(owner.asked).toEqual(['6a1f2c3d4e5f60718293a4b5']);
    expect(buildUnfurlAttachment(url, shown as ResolvedPage).text).toContain('handbook contents');
  });
});

describe('extractPagePaths', () => {
  it('keeps only links to the wiki host and returns the page path', () => {
    const urls = ['https://wiki.example.com/team/handbook', 'https://evil.example.com/team/handbook', 'https://wiki.example.com/'];
    const out = extractPagePaths(urls, BASE_URL);
    expect(out.get('https://wiki.example.com/team/handbook')).toBe('/team/handbook');
    expect(out.has('https://evil.example.com/team/handbook')).toBe(false);
    // The root portal is not an unfurlable page.
    expect(out.has('https://wiki.example.com/')).toBe(false);
  });

  it('decodes percent-encoded paths and drops query/fragment', () => {
    const url = 'https://wiki.example.com/%E3%83%81%E3%83%BC%E3%83%A0/notes?compare=1#x';
    const out = extractPagePaths([url], BASE_URL);
    expect(out.get(url)).toBe('/チーム/notes');
  });

  it('reads + and %20 as a space, the way the web app writes page URLs', () => {
    const plus = `${BASE_URL}/team/my+page`;
    const encoded = `${BASE_URL}/team/my%20page`;
    const out = extractPagePaths([plus, encoded], BASE_URL);
    expect(out.get(plus)).toBe('/team/my page');
    expect(out.get(encoded)).toBe('/team/my page');
  });

  it('drops app screens and routes where no page can live, so they get no card', () => {
    const screens = [
      '/admin',
      '/admin/users',
      '/_search?q=x',
      '/_r/5e1b2c3d4f5a6b7c8d9e0f12',
      '/_edit/team/handbook',
      '/-/health',
      '/login',
      '/logout',
      '/me',
      '/me/creating-pages',
      '/register',
      '/installer',
      '/api/health',
      '/activate?token=x',
      '/confirm-email',
      '/forgot-password',
      '/reset-password',
      '/invite/accept',
      '/oauth/authorize',
      '/oauth/device',
      '/trash',
      '/user',
      '/user/',
      '/user/alice/bookmarks',
    ].map((path) => `${BASE_URL}${path}`);

    expect([...extractPagePaths(screens, BASE_URL).keys()]).toEqual([]);
  });

  it('keeps every path a page can live at, including look-alikes of the screens', () => {
    const paths = [
      '/meeting',
      '/apiary',
      '/team/admin',
      '/team/',
      '/trash/team/handbook',
      '/user/alice',
      '/user/alice/memo',
      '/invite/guests',
      '/oauth/setup-guide',
    ];

    const out = extractPagePaths(
      paths.map((path) => `${BASE_URL}${path}`),
      BASE_URL,
    );

    expect([...out.values()]).toEqual(paths);
  });

  it('detects a bare ObjectId permalink', () => {
    expect(isPageIdPath('/5e1b2c3d4f5a6b7c8d9e0f12')).toBe(true);
    expect(isPageIdPath('/team/handbook')).toBe(false);
    expect(pageIdFromPath('/5e1b2c3d4f5a6b7c8d9e0f12')).toBe('5e1b2c3d4f5a6b7c8d9e0f12');
  });
});

describe('handleSlackEvent — dispatcher', () => {
  const now = Math.floor(Date.now() / 1000);

  async function postEvent(body: string, headers: Record<string, string>): Promise<Response> {
    const app = new Hono();
    const ctx = stubCtx({ botToken: '', signingSecret: SIGNING_SECRET });
    app.post('/events', (c) => handleSlackEvent(c, ctx, BASE_URL));
    return app.request('/events', { method: 'POST', headers, body });
  }

  it('echoes the url_verification challenge after a valid signature', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
    const res = await postEvent(body, {
      'x-slack-request-timestamp': String(now),
      'x-slack-signature': sign(body, now),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ challenge: 'abc123' });
  });

  it('rejects an invalid signature with 401', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
    const res = await postEvent(body, {
      'x-slack-request-timestamp': String(now),
      'x-slack-signature': 'v0=deadbeef',
    });
    expect(res.status).toBe(401);
  });

  it('rejects an expired timestamp with 401 (replay guard)', async () => {
    const oldTs = now - 6 * 60;
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
    const res = await postEvent(body, {
      'x-slack-request-timestamp': String(oldTs),
      'x-slack-signature': sign(body, oldTs),
    });
    expect(res.status).toBe(401);
  });

  it('ACKs an event_callback immediately (200) without awaiting side effects', async () => {
    const body = JSON.stringify({ type: 'event_callback', event: { type: 'app_mention' } });
    const res = await postEvent(body, {
      'x-slack-request-timestamp': String(now),
      'x-slack-signature': sign(body, now),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});

describe('handleSlackEvent — link_shared cards', () => {
  const readableUrl = `${BASE_URL}/team/handbook`;
  const unreadableUrl = `${BASE_URL}/secret/notes`;
  const missingUrl = `${BASE_URL}/no/such/page`;
  const spacedUrl = `${BASE_URL}/team/my+page`;

  const docs: Record<string, { id: string; body: string }> = {
    '/team/handbook': { id: '6a1f2c3d4e5f60718293a4b5', body: 'handbook contents' },
    '/secret/notes': { id: '6a1f2c3d4e5f60718293a4b6', body: 'top secret contents' },
    '/team/my page': { id: '6a1f2c3d4e5f60718293a4b7', body: 'spaced contents' },
  };
  const readableIds = [docs['/team/handbook'].id, docs['/team/my page'].id];

  const ctx: PluginContext = {
    ...stubCtx({ botToken: '', signingSecret: SIGNING_SECRET }),
    pageAccess: { isReadableByEveryone: async (pageId: string) => readableIds.includes(pageId) },
    model: () => ({
      find: () => {
        const query = { select: () => query, sort: () => query, limit: () => query, read: () => query, lean: async () => [] };
        return query;
      },
      findOne: ({ path }: { path: string }) => ({
        populate: () => ({
          lean: async () => {
            const found = docs[path];
            return found ? { _id: { toString: () => found.id }, path, updatedAt: new Date(1_700_000_000_000), revision: { body: found.body } } : null;
          },
        }),
      }),
    }),
  };

  it('unreadable and missing pages get the same card, readable ones the rich card', async () => {
    let posted: (args: Parameters<typeof slackClient.postUnfurls>[0]) => void = () => undefined;
    const call = new Promise<Parameters<typeof slackClient.postUnfurls>[0]>((resolve) => {
      posted = resolve;
    });
    const spy = jest.spyOn(slackClient, 'postUnfurls').mockImplementation(async (args) => posted(args));
    try {
      const app = new Hono();
      app.post('/events', (c) => handleSlackEvent(c, ctx, BASE_URL));
      const body = JSON.stringify({
        type: 'event_callback',
        event: { type: 'link_shared', channel: 'C1', message_ts: '1.2', links: [readableUrl, spacedUrl, unreadableUrl, missingUrl].map((url) => ({ url })) },
      });
      const now = Math.floor(Date.now() / 1000);
      await app.request('/events', { method: 'POST', headers: { 'x-slack-request-timestamp': String(now), 'x-slack-signature': sign(body, now) }, body });

      const { unfurls } = await call;
      const { title_link: unreadableLink, ...unreadableCard } = unfurls[unreadableUrl];
      const { title_link: missingLink, ...missingCard } = unfurls[missingUrl];
      expect(unreadableLink).toBe(unreadableUrl);
      expect(missingLink).toBe(missingUrl);
      expect(unreadableCard).toStrictEqual(missingCard);
      expect(unfurls[unreadableUrl]).toStrictEqual(buildUnavailableAttachment(unreadableUrl));
      expect(unfurls[readableUrl]).toMatchObject({ title: 'handbook', footer: '/team/handbook', text: 'handbook contents', ts: '1700000000' });
      expect(unfurls[spacedUrl]).toMatchObject({ title: 'my page', title_link: spacedUrl, footer: '/team/my page', text: 'spaced contents' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('buildUnfurlAttachment — HTML (artifact) page', () => {
  const url = 'https://wiki.example.com/team/report';
  const html = (head: string, body: string) => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
  const page = (body: string): ResolvedPage => ({
    path: '/team/report',
    body,
    contentType: 'artifact',
    updatedAtMs: 1_700_000_000_000,
  });

  it('uses <title> as title, falling back to the path tail', () => {
    expect(buildUnfurlAttachment(url, page(html('<title> My  Report </title>', '<p>x</p>'))).title).toBe('My Report');
    expect(buildUnfurlAttachment(url, page(html('', '<p>x</p>'))).title).toBe('report');
  });

  it('prefers the meta description over visible text', () => {
    const att = buildUnfurlAttachment(url, page(html('<meta name="description" content="Short summary">', '<p>Body words</p>')));
    expect(att.text).toBe('Short summary');
  });

  it('uses visible text without CSS or tag names when there is no description', () => {
    const att = buildUnfurlAttachment(url, page(html('<style>.a{color:red}</style>', '<h1>A</h1><p>B</p>')));
    expect(att.text).toBe('A B');
  });

  it('escapes & < > in title and text, and does not cut an escape in half', () => {
    const att = buildUnfurlAttachment(url, page(html('<title>a &lt; b</title>', '<p>a &lt; b &amp; c &gt; d</p>')));
    expect(att.title).toBe('a &lt; b');
    expect(att.text).toBe('a &lt; b &amp; c &gt; d');
    const long = buildUnfurlAttachment(url, page(html('', `<p>${'a'.repeat(299)}&amp;bbb</p>`)));
    expect(long.text).toBe(`${'a'.repeat(299)}&amp;…`);
    expect(att.mrkdwn_in).toBeUndefined();
  });

  it('sets footer with HTML page marker and ts', () => {
    const att = buildUnfurlAttachment(url, page(html('', '<p>x</p>')));
    expect(att.footer).toBe('/team/report · HTML page');
    expect(att.ts).toBe('1700000000');
  });

  it('degrades to a text-less card when extraction throws, never emitting raw HTML', () => {
    const spy = jest.spyOn(htmlPreview, 'extractHtmlPreview').mockImplementation(() => {
      throw new Error('boom');
    });
    try {
      const att = buildUnfurlAttachment(url, page(html('<title>T</title>', '<p>x</p>')));
      expect(att.title).toBe('report');
      expect(att.text).toBeUndefined();
      expect(att.footer).toBe('/team/report · HTML page');
      expect(JSON.stringify(att)).not.toContain('<');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('resolvePage — contentType (R-1)', () => {
  const ctxFor = (revision: unknown) =>
    ({
      pageAccess: { isReadableByEveryone: async () => true },
      model: () => ({
        findOne: () => ({
          populate: () => ({ lean: async () => ({ _id: { toString: () => '6a1f2c3d4e5f60718293a4b5' }, path: '/p', updatedAt: null, revision }) }),
        }),
      }),
    }) as unknown as PluginContext;

  it('maps only artifact to artifact', async () => {
    expect((await resolvePage(ctxFor({ body: 'x', contentType: 'artifact' }), '/p'))?.contentType).toBe('artifact');
    expect((await resolvePage(ctxFor({ body: 'x', contentType: 'markdown' }), '/p'))?.contentType).toBe('markdown');
    expect((await resolvePage(ctxFor({ body: 'x' }), '/p'))?.contentType).toBe('markdown');
    expect((await resolvePage(ctxFor(null), '/p'))?.contentType).toBe('markdown');
  });
});

interface FixturePage {
  id: string;
  path: string;
  status?: string | null;
  redirectTo?: string | null;
  accessPolicyTransition?: unknown;
  historyTransition?: unknown;
  body?: string;
  contentType?: string;
}

const hexId = (n: number) => n.toString(16).padStart(24, '0');

/**
 * A PluginContext whose Page model answers `findOne` (exact path / id) and a
 * `find` that really applies the folder scan's filter, sort, limit and read
 * preference to `pages`, recording every call.
 */
function makeUnfurlPageFixture(opts: {
  pages: FixturePage[];
  readable: (id: string) => boolean;
  /** What a secondary-read query sees; the scan must never use it. */
  secondaryPages?: FixturePage[];
  /** Runs before each folder batch is served (0-based), to mutate `pages` mid-scan. */
  beforeBatch?: (n: number) => void;
  failBatch?: number;
}) {
  const findCalls: { filter: Record<string, any>; fields?: string; sort?: unknown; limit?: number; read?: string }[] = [];
  const asked: string[] = [];
  const warns: unknown[][] = [];
  const populateCalls: string[] = [];
  const ctx = {
    ...stubCtx({ botToken: '', signingSecret: SIGNING_SECRET }),
    log: { debug: () => undefined, info: () => undefined, warn: (...a: unknown[]) => void warns.push(a), error: () => undefined },
    pageAccess: {
      isReadableByEveryone: async (id: string) => {
        asked.push(id);
        return opts.readable(id);
      },
    },
    model: () => ({
      findOne: (filter: { path?: string; _id?: string }) => ({
        populate: (field: string) => {
          populateCalls.push(field);
          return {
            lean: async () => {
              const page = opts.pages.find((p) => (filter.path !== undefined ? p.path === filter.path : p.id === filter._id));
              return page
                ? { _id: { toString: () => page.id }, path: page.path, updatedAt: null, revision: { body: page.body ?? '', contentType: page.contentType } }
                : null;
            },
          };
        },
      }),
      find: (filter: Record<string, any>) => {
        const call: (typeof findCalls)[number] = { filter };
        findCalls.push(call);
        const batch = findCalls.length - 1;
        const query = {
          select: (f: string) => ((call.fields = f), query),
          sort: (o: unknown) => ((call.sort = o), query),
          limit: (n: number) => ((call.limit = n), query),
          read: (r: string) => ((call.read = r), query),
          lean: async () => {
            opts.beforeBatch?.(batch);
            if (opts.failBatch === batch) throw new Error('db down');
            const source = call.read === 'primary' ? opts.pages : (opts.secondaryPages ?? opts.pages);
            const prefix = new RegExp(filter.path.$regex);
            return source
              .filter(
                (p) =>
                  prefix.test(p.path) &&
                  p.path > filter.path.$gt &&
                  (p.redirectTo ?? null) === null &&
                  [null, 'published'].includes(p.status ?? null) &&
                  (p.accessPolicyTransition ?? null) === null &&
                  (p.historyTransition ?? null) === null,
              )
              .sort((a, b) => (a.path < b.path ? -1 : 1))
              .slice(0, call.limit)
              .map((p) => ({ _id: { toString: () => p.id }, path: p.path }));
          },
        };
        return query;
      },
    }),
  } as unknown as PluginContext;
  return { ctx, findCalls, asked, warns, populateCalls };
}

/** Deliver a signed link_shared event and resolve with what would be posted to Slack. */
async function shareLinks(ctx: PluginContext, urls: string[]) {
  let posted: (args: Parameters<typeof slackClient.postUnfurls>[0]) => void = () => undefined;
  const call = new Promise<Parameters<typeof slackClient.postUnfurls>[0]>((resolve) => {
    posted = resolve;
  });
  const spy = jest.spyOn(slackClient, 'postUnfurls').mockImplementation(async (args) => posted(args));
  try {
    const app = new Hono();
    app.post('/events', (c) => handleSlackEvent(c, ctx, BASE_URL));
    const body = JSON.stringify({
      type: 'event_callback',
      event: { type: 'link_shared', channel: 'C1', message_ts: '1.2', links: urls.map((url) => ({ url })) },
    });
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.request('/events', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sign(body, ts) },
      body,
    });
    expect(res.status).toBe(200);
    return await call;
  } finally {
    spy.mockRestore();
  }
}

const pagesUnder = (folder: string, n: number, extra: Partial<FixturePage> = {}, offset = 0): FixturePage[] =>
  Array.from({ length: n }, (_, i) => ({ id: hexId(offset + i + 1), path: `${folder}/p${String(i).padStart(3, '0')}`, ...extra }));

describe('isWebPageIdPath', () => {
  it('is true only for a single lowercase 24-hex segment, with or without a trailing slash', () => {
    expect(isWebPageIdPath('/0123456789abcdef01234567')).toBe(true);
    expect(isWebPageIdPath('/0123456789abcdef01234567/')).toBe(true);
    expect(isWebPageIdPath('/0123456789ABCDEF01234567/')).toBe(false);
    expect(isWebPageIdPath('/team/0123456789abcdef01234567')).toBe(false);
    expect(isWebPageIdPath('/0123456789abcdef0123456')).toBe(false);
  });
});

describe('buildFolderAttachment', () => {
  const url = 'https://wiki.example.com/Weall/ideas?compare=1#heading';

  it.each([
    [1, '1 page readable by everyone.'],
    [2, '2 pages readable by everyone.'],
    [10, '10 pages readable by everyone.'],
    [11, 'More than 10 pages readable by everyone.'],
  ])('shows %i as one fixed English line', (count, text) => {
    expect(buildFolderAttachment(url, '/Weall/ideas/', count)).toStrictEqual({ title: 'ideas/', title_link: url, footer: '/Weall/ideas/', text });
    expect(FOLDER_PAGE_COUNT_LIMIT).toBe(10);
  });

  it('escapes Slack control characters and keeps Unicode and spaces', () => {
    const card = buildFolderAttachment(url, '/a & b/<チーム> x/', 1);
    expect(card.title).toBe('&lt;チーム&gt; x/');
    expect(card.footer).toBe('/a &amp; b/&lt;チーム&gt; x/');
    expect(Object.keys(card).sort()).toEqual(['footer', 'text', 'title', 'title_link']);
  });
});

describe('resolveFolderCount', () => {
  const all = () => true;

  it('counts descendants at any depth, once each, and skips everything else', async () => {
    const f = makeUnfurlPageFixture({
      readable: all,
      pages: [
        { id: hexId(1), path: '/F/ideas/a' },
        { id: hexId(2), path: '/F/ideas/a/b/' },
        { id: hexId(3), path: '/F/ideas/deep/er/page', status: 'published' },
        { id: hexId(4), path: '/F/ideas' },
        { id: hexId(5), path: '/F/ideas/' },
        { id: hexId(6), path: '/F/ideas2/a' },
        { id: hexId(7), path: '/F/ideas//bad' },
        { id: hexId(8), path: '/F/ideas/x//bad' },
        { id: hexId(9), path: '/F/ideas/redirect', redirectTo: '/F/elsewhere' },
        { id: hexId(10), path: '/F/ideas/draft', status: 'draft' },
        { id: hexId(11), path: '/F/ideas/deleted', status: 'deleted' },
        { id: hexId(12), path: '/F/ideas/renaming', status: 'renaming' },
        { id: hexId(13), path: '/F/ideas/marked', accessPolicyTransition: {} },
        { id: hexId(14), path: '/F/ideas/hist', historyTransition: {} },
        { id: hexId(15), path: '/F/ideas/legacy', status: null },
        { id: hexId(16), path: '/F/ideaX' },
      ],
    });
    expect(await resolveFolderCount(f.ctx, '/F/ideas/')).toBe(4);
    expect(f.asked.sort()).toEqual([hexId(1), hexId(2), hexId(3), hexId(15)].sort());
  });

  it('treats regex metacharacters in the folder name literally', async () => {
    const f = makeUnfurlPageFixture({
      readable: all,
      pages: [
        { id: hexId(1), path: '/a.b+(c)/x' },
        { id: hexId(2), path: '/aXb+(c)/x' },
      ],
    });
    expect(await resolveFolderCount(f.ctx, '/a.b+(c)/')).toBe(1);
  });

  it('returns 0 for a virtual folder and never asks about a page it did not fetch', async () => {
    const f = makeUnfurlPageFixture({ readable: all, pages: [] });
    expect(await resolveFolderCount(f.ctx, '/none/')).toBe(0);
    expect(f.asked).toEqual([]);
  });

  it('walks 50-row batches with a strict path cursor, all from the primary, skipping restricted pages', async () => {
    const pages = pagesUnder('/F', 120);
    const readable = new Set([hexId(115), hexId(120)]);
    const f = makeUnfurlPageFixture({ pages, readable: (id) => readable.has(id), secondaryPages: [] });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(2);
    expect(f.findCalls.map((c) => c.filter.path.$gt)).toEqual(['/F/', '/F/p049', '/F/p099']);
    for (const c of f.findCalls) {
      expect(c).toMatchObject({ fields: '_id path', sort: { path: 1 }, limit: FOLDER_SCAN_BATCH_SIZE, read: 'primary' });
      expect(c.filter).toMatchObject({ redirectTo: null, status: { $in: [null, 'published'] }, accessPolicyTransition: null, historyTransition: null });
    }
    expect(f.asked).toHaveLength(120);
    expect(f.populateCalls).toEqual([]);
  });

  it('ends on an empty batch when the last batch is exactly full', async () => {
    const f = makeUnfurlPageFixture({ pages: pagesUnder('/F', 50), readable: all });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(10 + 1);
    const g = makeUnfurlPageFixture({ pages: pagesUnder('/F', 50), readable: (id) => id === hexId(1) });
    expect(await resolveFolderCount(g.ctx, '/F/')).toBe(1);
    expect(g.findCalls).toHaveLength(2);
  });

  it('reports 11 as soon as the 11th page is counted, without reading further', async () => {
    const f = makeUnfurlPageFixture({ pages: pagesUnder('/F', 120), readable: all });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(11);
    expect(f.asked).toHaveLength(11);
    expect(f.findCalls).toHaveLength(1);
  });

  it('shows exactly 10 readable pages when 10 is the whole answer', async () => {
    const f = makeUnfurlPageFixture({ pages: pagesUnder('/F', 60), readable: (id) => Number.parseInt(id, 16) <= 10 });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(10);
    expect(f.asked).toHaveLength(60);
  });

  it('counts a page renamed behind the cursor between batches only once', async () => {
    const pages = pagesUnder('/F', 60);
    const f = makeUnfurlPageFixture({
      pages,
      readable: (id) => id === hexId(1) || id === hexId(60),
      beforeBatch: (n) => {
        if (n === 1) pages[0].path = '/F/zzz';
      },
    });
    // p000 is counted in batch 0, then renamed past the cursor and fetched again in batch 1.
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(2);
    expect(f.asked.filter((id) => id === hexId(1))).toHaveLength(1);
  });

  it('does not let a duplicate row stand in for the 11th page', async () => {
    const pages = [...pagesUnder('/F', 10), ...pagesUnder('/F', 45, {}, 100).map((p, i) => ({ ...p, path: `/F/q${String(i).padStart(3, '0')}` }))];
    const f = makeUnfurlPageFixture({
      pages,
      readable: (id) => Number.parseInt(id, 16) <= 10,
      beforeBatch: (n) => {
        if (n === 1) pages[0].path = '/F/zzz';
      },
    });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(10);
  });

  it('ignores a page that has left the folder on the primary even if a secondary still lists it', async () => {
    const stale = pagesUnder('/F', 3);
    const f = makeUnfurlPageFixture({ pages: [{ ...stale[0], path: '/elsewhere/p000' }, stale[1]], secondaryPages: stale, readable: all });
    expect(await resolveFolderCount(f.ctx, '/F/')).toBe(1);
    expect(f.findCalls.every((c) => c.read === 'primary')).toBe(true);
  });

  it('propagates a failed candidate query', async () => {
    const f = makeUnfurlPageFixture({ pages: pagesUnder('/F', 60), readable: () => false, failBatch: 1 });
    await expect(resolveFolderCount(f.ctx, '/F/')).rejects.toThrow('db down');
  });
});

describe('handleSlackEvent — folder cards', () => {
  const folderUrl = `${BASE_URL}/Weall/ideas?compare=1#heading`;
  const slashUrl = `${BASE_URL}/Weall/ideas/`;
  const unavailable = (url: string) => buildUnavailableAttachment(url);

  it('shows the same folder card for the path with and without a trailing slash, linking to the posted URL', async () => {
    const f = makeUnfurlPageFixture({
      readable: () => true,
      pages: [
        { id: hexId(1), path: '/Weall/ideas/a/b/c/deep' },
        { id: hexId(2), path: '/Weall/ideas/direct' },
      ],
    });
    const { unfurls } = await shareLinks(f.ctx, [folderUrl, slashUrl]);
    expect(unfurls[folderUrl]).toStrictEqual({ title: 'ideas/', title_link: folderUrl, footer: '/Weall/ideas/', text: '2 pages readable by everyone.' });
    expect(unfurls[slashUrl]).toStrictEqual({ title: 'ideas/', title_link: slashUrl, footer: '/Weall/ideas/', text: '2 pages readable by everyone.' });
  });

  it('caps the count wording at more than 10', async () => {
    const f = makeUnfurlPageFixture({ readable: () => true, pages: pagesUnder('/Weall/ideas', 30) });
    const { unfurls } = await shareLinks(f.ctx, [folderUrl]);
    expect(unfurls[folderUrl].text).toBe('More than 10 pages readable by everyone.');
  });

  it('prefers a readable page with the exact path, without scanning', async () => {
    const f = makeUnfurlPageFixture({
      readable: () => true,
      pages: [{ id: hexId(1), path: '/Weall/ideas', body: 'the ideas page' }, ...pagesUnder('/Weall/ideas', 3, {}, 10)],
    });
    const { unfurls } = await shareLinks(f.ctx, [`${BASE_URL}/Weall/ideas`]);
    expect(unfurls[`${BASE_URL}/Weall/ideas`]).toMatchObject({ title: 'ideas', text: 'the ideas page' });
    expect(f.findCalls).toEqual([]);
  });

  it('gives a folder whose own page is hidden the same card as one with no such page, and ignores restricted descendants', async () => {
    const children = pagesUnder('/Weall/ideas', 3, {}, 10);
    const readableId = children[0].id;
    const withHiddenParent = makeUnfurlPageFixture({ readable: (id) => id === readableId, pages: [{ id: hexId(1), path: '/Weall/ideas' }, ...children] });
    const bare = makeUnfurlPageFixture({ readable: (id) => id === readableId, pages: [children[0]] });
    const a = await shareLinks(withHiddenParent.ctx, [folderUrl]);
    const b = await shareLinks(bare.ctx, [folderUrl]);
    expect(a.unfurls[folderUrl]).toStrictEqual(b.unfurls[folderUrl]);
    expect(a.unfurls[folderUrl].text).toBe('1 page readable by everyone.');
  });

  it('gives a tree of only restricted pages the same card as an empty one', async () => {
    const restricted = makeUnfurlPageFixture({ readable: () => false, pages: pagesUnder('/Weall/ideas', 5) });
    const empty = makeUnfurlPageFixture({ readable: () => false, pages: [] });
    const a = await shareLinks(restricted.ctx, [folderUrl]);
    const b = await shareLinks(empty.ctx, [folderUrl]);
    expect(a.unfurls[folderUrl]).toStrictEqual(unavailable(folderUrl));
    expect(b.unfurls[folderUrl]).toStrictEqual(unavailable(folderUrl));
  });

  it('never scans for a path the web app resolves as a page ID, in either slash form', async () => {
    const hex = '0123456789abcdef01234567';
    const f = makeUnfurlPageFixture({ readable: () => true, pages: [{ id: hexId(1), path: `/${hex}/child` }] });
    const urls = [`${BASE_URL}/${hex}`, `${BASE_URL}/${hex}/`];
    const { unfurls } = await shareLinks(f.ctx, urls);
    for (const url of urls) expect(unfurls[url]).toStrictEqual(unavailable(url));
    expect(f.findCalls).toEqual([]);
  });

  it('still treats a deep or uppercase hex name as a folder', async () => {
    const url = `${BASE_URL}/team/0123456789abcdef01234567`;
    const f = makeUnfurlPageFixture({ readable: () => true, pages: [{ id: hexId(1), path: '/team/0123456789abcdef01234567/a' }] });
    const { unfurls } = await shareLinks(f.ctx, [url]);
    expect(unfurls[url].text).toBe('1 page readable by everyone.');
  });

  it('posts the unavailable card for a failed scan, logs a fixed line, and still posts the other links', async () => {
    const good = `${BASE_URL}/team/handbook`;
    const f = makeUnfurlPageFixture({
      readable: (id) => id === hexId(1),
      pages: [{ id: hexId(1), path: '/team/handbook', body: 'handbook contents' }, ...pagesUnder('/Weall/ideas', 60, {}, 100)],
      failBatch: 1,
    });
    const { unfurls, channel, ts } = await shareLinks(f.ctx, [folderUrl, good]);
    expect({ channel, ts }).toEqual({ channel: 'C1', ts: '1.2' });
    expect(unfurls[folderUrl]).toStrictEqual(unavailable(folderUrl));
    expect(unfurls[good]).toMatchObject({ title: 'handbook' });
    expect(f.warns).toEqual([['Slack folder unfurl lookup failed', { channel: 'C1', messageTs: '1.2' }]]);
  });

  it('ACKs before the candidate query settles', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = makeUnfurlPageFixture({ readable: () => true, pages: pagesUnder('/Weall/ideas', 2), beforeBatch: () => undefined });
    const model = f.ctx.model('Page') as { find: (filter: Record<string, unknown>) => { lean: () => Promise<unknown> } };
    const ctx = {
      ...f.ctx,
      model: () => ({
        ...model,
        find: (filter: Record<string, unknown>) => {
          const query = model.find(filter);
          const lean = query.lean.bind(query);
          query.lean = async () => (await gate, lean());
          return query;
        },
      }),
    } as PluginContext;
    // shareLinks asserts the 200 ACK before it waits for the post, and the scan is still gated at that point.
    const pending = shareLinks(ctx, [folderUrl]);
    release();
    const { unfurls } = await pending;
    expect(unfurls[folderUrl].text).toBe('2 pages readable by everyone.');
  });
});

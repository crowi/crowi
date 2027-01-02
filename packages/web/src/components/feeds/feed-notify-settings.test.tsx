import type { FeedNotificationSettingsResponse } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_FEED_NAME, makeFeed } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule, nextNavigationMockModule } from '@/lib/test-utils/mocks';

const api = vi.hoisted(() => ({ feed: vi.fn(), settings: vi.fn(), slack: vi.fn(), crowi: vi.fn(), resume: vi.fn(), test: vi.fn(), channels: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: {
      ':id': {
        $get: api.feed,
        notify: {
          $get: api.settings,
          crowi: { $patch: api.crowi },
          slack: { $patch: api.slack, test: { $post: api.test }, resume: { $post: api.resume }, channels: { $get: api.channels } },
        },
      },
    },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1', admin: false } }) }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => nextNavigationMockModule({ push: vi.fn() }));

import * as m from '@paraglide/messages.js';
import { feedKeys } from '@/lib/feed-api';
import { type NotifyPayload, setNotifyBackend } from '@/lib/notify';
import { FeedNotifySettings } from './feed-notify-settings';

const toasts: NotifyPayload[] = [];
setNotifyBackend({ show: (payload) => toasts.push(payload), dismiss: () => {} });
afterAll(() => setNotifyBackend(null));

// jsdom has no scrolling, which the select lists call.
Element.prototype.scrollIntoView = vi.fn();

const CHANNELS = [
  { id: 'C0000001', name: 'dev', isMember: true, isPrivate: false },
  { id: 'C0000002', name: 'random', isMember: false, isPrivate: false },
];
const listOf = (channels: typeof CHANNELS, extra: object = {}) =>
  makeApiResponse(200, { available: true, reason: null, channels, truncated: false, privateChannels: 'included', ...extra });

type Overrides = Partial<Omit<FeedNotificationSettingsResponse, 'slack'>> & { slack?: Partial<FeedNotificationSettingsResponse['slack']> };
const makeSettings = ({ slack, ...rest }: Overrides = {}): FeedNotificationSettingsResponse => ({
  feedId: 'feed-1',
  owner: { id: 'u1', name: 'Alice' },
  messageLocale: 'en',
  canEdit: true,
  slack: {
    available: true,
    enabled: false,
    channel: null,
    timing: 'daily',
    timeOfDay: '09:00',
    timeZone: 'UTC',
    content: 'title_and_excerpt',
    pageScope: 'everyone',
    ...slack,
  },
  crowi: { enabled: false },
  ...rest,
});
const configured = { enabled: true, channel: { id: 'C0000001', name: 'dev', isPrivate: false }, timeZone: 'Asia/Tokyo' };
const notOwner: Overrides = { canEdit: false, owner: { id: 'u2', name: 'Bob' }, slack: configured };

function serve(overrides: Overrides = {}) {
  const settings = makeSettings(overrides);
  api.settings.mockResolvedValue(makeApiResponse(200, settings));
  return settings;
}

async function renderScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <FeedNotifySettings id="feed-1" />
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { level: 1, name: m['feeds.notify.title']() });
  return { client, ...view };
}

const slackSwitch = () => screen.getByRole('switch', { name: m['feeds.notify.slack_switch']() });
const crowiSwitch = () => screen.getByRole('switch', { name: m['feeds.notify.crowi']() });
const channelInput = () => screen.getByRole('combobox', { name: m['feeds.notify.channel']() });
const choice = (name: string) => screen.getByRole('combobox', { name });
const saveButton = () => screen.getByRole('button', { name: m['feeds.builder.save']() });
const testButton = () => screen.getByRole('button', { name: m['feeds.notify.test']() });
const save = () => act(async () => fireEvent.click(saveButton()));
const pick = async (label: string, option: string) => {
  fireEvent.keyDown(choice(label), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: option }));
};
const pickChannel = async (name: string) => {
  await waitFor(() => expect(channelInput()).toBeEnabled());
  fireEvent.focus(channelInput());
  fireEvent.click(screen.getByRole('option', { name }));
};

beforeEach(() => {
  toasts.length = 0;
  for (const mock of Object.values(api)) mock.mockReset();
  api.feed.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
  api.channels.mockResolvedValue(listOf(CHANNELS));
  serve();
});

describe('FeedNotifySettings', () => {
  it('lays out the sections in order, names the creator to the creator too and titles the tab', async () => {
    await renderScreen();

    expect(screen.getByRole('link', { name: 'Daily reports' })).toHaveAttribute('href', '/_feeds/feed-1');
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
      m['feeds.notify.title'](),
      m['feeds.notify.self_heading'](),
      m['feeds.notify.team_heading'](),
      m['feeds.notify.preview_heading'](),
    ]);
    expect(screen.getByText(m['feeds.notify.owner_only']({ name: 'Alice' }))).toBeInTheDocument();
    expect(screen.getByText(m['feeds.notify.timing_hint']())).toBeInTheDocument();
    expect(document.title).toBe(`${m['feeds.notify.title']()} - Crowi`);
  });

  it('says it is loading', () => {
    api.settings.mockReturnValue(new Promise(() => {}));
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <FeedNotifySettings id="feed-1" />
      </QueryClientProvider>,
    );

    expect(screen.getByRole('status')).toHaveTextContent(m['feeds.builder.loading']());
  });

  it.each(['feed', 'settings'] as const)('shows the not-found card when the %s answers 404', async (which) => {
    api[which].mockResolvedValue(makeApiResponse(404, {}));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <FeedNotifySettings id="feed-1" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(m['feeds.view.not_found_title']())).toBeInTheDocument();
  });

  it('offers a retry when reading fails', async () => {
    api.settings.mockResolvedValueOnce(makeApiResponse(500, {}));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <FeedNotifySettings id="feed-1" />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: m['common.retry']() }));
    expect(await screen.findByRole('heading', { name: m['feeds.notify.title']() })).toBeInTheDocument();
  });

  it('sends the Crowi switch only on save, and stays changed when that fails', async () => {
    api.crowi.mockResolvedValue(makeApiResponse(500, {}));
    await renderScreen();

    fireEvent.click(crowiSwitch());
    expect(api.crowi).not.toHaveBeenCalled();
    await save();

    expect(api.crowi).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { enabled: true } });
    expect(toasts.map((toast) => toast.message)).toEqual([m['feeds.notify.save_crowi_error']()]);
    expect(crowiSwitch()).toHaveAttribute('aria-checked', 'true');
    expect(api.slack).not.toHaveBeenCalled();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  });

  it('gives someone else the Slack settings to look at only, without asking for channels', async () => {
    serve(notOwner);
    api.crowi.mockResolvedValue(makeApiResponse(200, { enabled: true }));
    await renderScreen();

    for (const control of [
      slackSwitch(),
      channelInput(),
      choice(m['feeds.notify.timing']()),
      screen.getByLabelText(m['feeds.notify.time']()),
      choice(m['feeds.notify.content']()),
      choice(m['feeds.notify.page_scope']()),
      testButton(),
    ]) {
      expect(control).toBeDisabled();
    }
    expect(channelInput()).toHaveValue('#dev');
    expect(screen.getByText(m['feeds.notify.owner_only']({ name: 'Bob' }))).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.notify.channel_unavailable']())).not.toBeInTheDocument();

    fireEvent.click(crowiSwitch());
    await save();

    expect(api.crowi).toHaveBeenCalled();
    expect(api.slack).not.toHaveBeenCalled();
    expect(api.channels).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing can post', { available: false }, undefined],
    ['the list is refused', {}, makeApiResponse(200, { available: false, reason: 'unsupported', channels: [] })],
    ['the request fails', {}, makeApiResponse(500, {})],
  ])('keeps the stored channel and asks for an administrator when %s', async (_label, slack, answer) => {
    serve({ slack: { ...configured, ...slack } });
    if (answer) api.channels.mockResolvedValue(answer);
    await renderScreen();

    expect(await screen.findByText(m['feeds.notify.channel_unavailable']())).toBeInTheDocument();
    expect(channelInput()).toBeDisabled();
    expect(channelInput()).toHaveValue('#dev');
  });

  it('asks to add the app to a channel it is not in, and saves it anyway', async () => {
    api.slack.mockResolvedValue(makeApiResponse(200, makeSettings()));
    await renderScreen();
    await pickChannel('#random');

    expect(screen.getByText(m['feeds.notify.channel_not_member']({ channel: '#random' }))).toBeInTheDocument();
    await save();
    expect(api.slack).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { channel: { id: 'C0000002' } } });
  });

  const truncatedList = (channels: typeof CHANNELS) => listOf(channels, { truncated: true });

  it.each([0, CHANNELS.length])('says only part of the channels is listed, with %i to choose from', async (count) => {
    api.channels.mockResolvedValue(truncatedList(CHANNELS.slice(0, count)));
    await renderScreen();

    expect(await screen.findByText(m['feeds.notify.channel_truncated']())).toBeInTheDocument();
  });

  it('keeps a stored channel the partial list lacks, and saves another setting', async () => {
    serve({ slack: { ...configured, channel: { id: 'C9', name: 'unlisted', isPrivate: false } } });
    api.channels.mockResolvedValue(truncatedList(CHANNELS));
    api.slack.mockResolvedValue(makeApiResponse(200, makeSettings()));
    await renderScreen();

    await waitFor(() => expect(channelInput()).toBeEnabled());
    expect(channelInput()).toHaveValue('#unlisted');
    await pick(m['feeds.notify.content'](), m['feeds.notify.content_title']());
    await save();

    expect(api.slack).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { content: 'title_only' } });
  });

  it('puts the advice to add the app before the note about a partial list', async () => {
    api.channels.mockResolvedValue(truncatedList(CHANNELS));
    await renderScreen();
    await pickChannel('#random');

    expect(screen.getByText(m['feeds.notify.channel_not_member']({ channel: '#random' }))).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.notify.channel_truncated']())).not.toBeInTheDocument();
  });

  it('warns about restricted pages only for the wider scope, and sends the value as is', async () => {
    api.slack.mockResolvedValue(makeApiResponse(200, makeSettings({ slack: { pageScope: 'owner_readable' } })));
    await renderScreen();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    await pick(m['feeds.notify.page_scope'](), m['feeds.notify.scope_owner']({ name: 'Alice' }));
    expect(screen.getByRole('note')).toHaveTextContent(m['feeds.notify.scope_warning']());
    await save();

    expect(api.slack).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { pageScope: 'owner_readable' } });
  });

  it('has a time field that "on every update" turns off, and the zone as text', async () => {
    serve({ slack: configured });
    await renderScreen();

    const time = screen.getByLabelText(m['feeds.notify.time']());
    expect(time).toHaveAttribute('type', 'time');
    expect(time).toBeEnabled();
    expect(screen.getByText('Asia/Tokyo')).toBeInTheDocument();
    fireEvent.keyDown(choice(m['feeds.notify.timing']()), { key: 'Enter' });
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
      m['feeds.notify.timing_daily'](),
      m['feeds.notify.timing_weekly'](),
      m['feeds.notify.timing_on_update'](),
    ]);
    fireEvent.click(screen.getByRole('option', { name: m['feeds.notify.timing_on_update']() }));
    expect(time).toBeDisabled();
  });

  it("saves Crowi first, then only the changed Slack fields, adding the browser's zone when turning Slack on", async () => {
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Asia/Tokyo' } as Intl.ResolvedDateTimeFormatOptions);
    const saved = makeSettings({ slack: { ...configured }, crowi: { enabled: true } });
    api.crowi.mockResolvedValue(makeApiResponse(200, { enabled: true }));
    api.slack.mockResolvedValue(makeApiResponse(200, saved));
    const { client } = await renderScreen();
    const invalidate = vi.spyOn(client, 'invalidateQueries');

    fireEvent.click(crowiSwitch());
    fireEvent.click(slackSwitch());
    await pickChannel('#dev');
    await save();
    zone.mockRestore();

    expect(api.slack).toHaveBeenCalledWith({
      param: { id: 'feed-1' },
      json: { enabled: true, channel: { id: 'C0000001' }, timeZone: 'Asia/Tokyo' },
    });
    expect(api.crowi.mock.invocationCallOrder[0]).toBeLessThan(api.slack.mock.invocationCallOrder[0]);
    expect(toasts.map((toast) => toast.message)).toEqual([m['feeds.notify.saved']()]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.detailOf('feed-1') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.lists });
    // Nothing differs any more, so leaving asks nothing.
    await waitFor(() => expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true));
  });

  it('puts a refused field under its control and stays changed', async () => {
    api.slack.mockResolvedValue(makeApiResponse(400, { error: { code: 'VALIDATION_ERROR', details: { fieldErrors: { channel: ['x'], timeOfDay: ['y'] } } } }));
    await renderScreen();
    fireEvent.click(slackSwitch());
    await save();

    expect(screen.getByText(m['feeds.notify.channel_required']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.notify.time_invalid']())).toBeInTheDocument();
    for (const [control, text] of [
      [channelInput(), m['feeds.notify.channel_required']()],
      [screen.getByLabelText(m['feeds.notify.time']()), m['feeds.notify.time_invalid']()],
    ] as const) {
      expect(control).toHaveAttribute('aria-invalid', 'true');
      expect(control).toHaveAccessibleDescription(expect.stringContaining(text));
    }
    expect(slackSwitch()).toHaveAttribute('aria-checked', 'true');
    expect(toasts).toEqual([]);
  });

  it('says when the save is refused', async () => {
    api.slack.mockResolvedValue(makeApiResponse(403, {}));
    await renderScreen();
    fireEvent.click(slackSwitch());
    await save();

    expect(toasts.map((toast) => toast.message)).toEqual([m['feeds.notify.save_forbidden']()]);
  });

  it('does not send twice while a save is on its way', async () => {
    api.slack.mockReturnValue(new Promise(() => {}));
    await renderScreen();
    fireEvent.click(slackSwitch());
    await save();

    const pending = screen.getByRole('button', { name: m['feeds.builder.saving']() });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(api.slack).toHaveBeenCalledTimes(1);
  });

  it('cannot test without a stored channel, or with unsaved Slack changes', async () => {
    await renderScreen();
    expect(testButton()).toBeDisabled();
    expect(testButton()).toHaveAccessibleDescription(m['feeds.notify.test_needs_channel']());
  });

  it('asks to save before testing changed Slack settings, but not a changed Crowi switch', async () => {
    serve({ slack: configured });
    await renderScreen();

    fireEvent.click(crowiSwitch());
    expect(testButton()).toBeEnabled();
    fireEvent.click(slackSwitch());
    expect(testButton()).toBeDisabled();
    expect(testButton()).toHaveAccessibleDescription(m['feeds.notify.test_needs_save']());
  });

  it('waits a minute after a sent test, and is off while sending', async () => {
    serve({ slack: configured });
    let answer: (value: unknown) => void = () => {};
    api.test.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await renderScreen();

    fireEvent.click(testButton());
    // The query client announces the pending request from a timer, which `act` does not wait for.
    await waitFor(() => expect(testButton()).toBeDisabled());
    await act(async () => answer(makeApiResponse(200, { ok: true })));

    expect(toasts.map((toast) => toast.message)).toEqual([m['feeds.notify.test_sent']()]);
    expect(testButton()).toBeDisabled();
    expect(testButton()).toHaveAccessibleDescription(m['feeds.notify.test_wait']({ seconds: 60 }));
  });

  it.each([
    [429, { error: { details: { retryAfterSeconds: 7 } } }, () => m['feeds.notify.test_wait']({ seconds: 7 })],
    [400, { error: { details: { fieldErrors: { channel: ['x'] } } } }, () => m['feeds.notify.channel_required']()],
  ])('shows a %i answer on the screen, without a toast', async (status, body, text) => {
    serve({ slack: configured });
    api.test.mockResolvedValue(makeApiResponse(status, body));
    await renderScreen();
    await act(async () => fireEvent.click(testButton()));

    expect(screen.getByText(text())).toBeInTheDocument();
    expect(toasts).toEqual([]);
  });

  it('starts the wait at the seconds the answer gave, however the clock moves while it is read', async () => {
    serve({ slack: configured });
    api.test.mockResolvedValue(makeApiResponse(429, { error: { details: { retryAfterSeconds: 7 } } }));
    await renderScreen();
    let clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
    try {
      await act(async () => fireEvent.click(testButton()));
      expect(testButton()).toHaveAccessibleDescription(m['feeds.notify.test_wait']({ seconds: 7 }));
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    [400, { error: { details: { fieldErrors: {} } } }, () => m['feeds.notify.test_failed']()],
    [
      502,
      { error: { details: { reason: 'channel-unavailable' } } },
      () => `${m['feeds.notify.test_failed']()} ${m['feeds.notify.failure.channel_unavailable']()}`,
    ],
    [503, { error: { code: 'SERVICE_UNAVAILABLE' } }, () => m['feeds.notify.test_unavailable']()],
  ])('reports a %i answer to a test', async (status, body, text) => {
    serve({ slack: configured });
    api.test.mockResolvedValue(makeApiResponse(status, body));
    await renderScreen();
    await act(async () => fireEvent.click(testButton()));

    expect(toasts.map((toast) => toast.message)).toEqual([text()]);
  });

  const state: NonNullable<FeedNotificationSettingsResponse['slackState']> = {
    paused: true,
    pausedAt: '2026-05-02T03:00:00.000Z',
    pauseReason: 'failed',
    consecutiveFailures: 3,
    lastFailureAt: '2026-05-02T02:00:00.000Z',
    lastFailureCode: 'channel-unavailable',
    lastSentAt: '2026-05-01T00:00:00.000Z',
  };
  const after = (key: 'feeds.notify.last_sent' | 'feeds.notify.paused') => m[key]({ time: '' }).split('(')[0].trim();

  it('shows a stopped delivery with its reason and resumes it', async () => {
    serve({ slack: configured, slackState: state });
    api.resume.mockResolvedValue(makeApiResponse(200, makeSettings({ slack: configured })));
    await renderScreen();

    expect(screen.getByText(after('feeds.notify.paused'), { exact: false })).toBeInTheDocument();
    expect(screen.getByText(m['feeds.notify.failure.channel_unavailable'](), { exact: false })).toBeInTheDocument();
    expect(screen.getByText(m['feeds.notify.paused_off_hint']())).toBeInTheDocument();
    expect(screen.getByText(after('feeds.notify.last_sent'), { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.notify.retry_next']())).not.toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: m['feeds.notify.resume']() })));
    expect(api.resume).toHaveBeenCalledWith({ param: { id: 'feed-1' } });
    await waitFor(() => expect(screen.queryByText(m['feeds.notify.paused_off_hint']())).not.toBeInTheDocument());
  });

  it('says a failure is tried again when delivery has not stopped', async () => {
    serve({ slack: configured, slackState: { ...state, paused: false, pausedAt: null, lastSentAt: null } });
    await renderScreen();

    expect(screen.getByText(m['feeds.notify.retry_next']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['feeds.notify.resume']() })).not.toBeInTheDocument();
    expect(screen.queryByText(after('feeds.notify.last_sent'), { exact: false })).not.toBeInTheDocument();
  });

  it('asks before leaving with a change, and saves from the dialog', async () => {
    api.crowi.mockResolvedValue(makeApiResponse(200, { enabled: true }));
    await renderScreen();
    const back = screen.getByRole('link', { name: 'Daily reports' });
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);

    fireEvent.click(crowiSwitch());
    fireEvent.click(back);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getAllByRole('button')).toHaveLength(3);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: m['edit.unsaved_action_save']() })));

    expect(api.crowi).toHaveBeenCalled();
  });

  it.each(['en', 'ja'] as const)('draws the sample in the message language (%s)', async (messageLocale) => {
    serve({ messageLocale });
    await renderScreen();

    expect(screen.getByText(m['feeds.notify.preview.read_all']({}, { locale: messageLocale }))).toBeInTheDocument();
    expect(screen.getByText(m['feeds.notify.preview.excerpt_1']({}, { locale: messageLocale }))).toBeInTheDocument();
  });

  it('leaves the opening lines out of the sample when only titles are sent', async () => {
    serve({ slack: { content: 'title_only' } });
    await renderScreen();

    expect(screen.queryByText(m['feeds.notify.preview.excerpt_1']({}, { locale: 'en' }))).not.toBeInTheDocument();
  });

  it('says a private name stays with the owner once a private channel is chosen', async () => {
    api.channels.mockResolvedValue(listOf([...CHANNELS, { id: 'G0000001', name: 'leads', isMember: true, isPrivate: true }]));
    await renderScreen();
    expect(screen.queryByText(m['feeds.notify.channel_private_note']())).not.toBeInTheDocument();

    await pickChannel(`#leads${m['feeds.notify.channel_private_badge']()}`);

    expect(channelInput()).toHaveValue('#leads');
    expect(screen.getByText(m['feeds.notify.channel_private_note']())).toBeInTheDocument();
    expect(channelInput()).toHaveAccessibleDescription(m['feeds.notify.channel_private_note']());
  });

  it('shows someone else a private channel without its name or a note', async () => {
    serve({ ...notOwner, slack: { ...configured, channel: { id: null, name: null, isPrivate: true } } });
    await renderScreen();

    expect(channelInput()).toHaveValue(m['feeds.notify.channel_private_hidden']());
    expect(screen.queryByText(m['feeds.notify.channel_private_note']())).not.toBeInTheDocument();
  });

  it('says a chosen channel cannot be chosen when the save refuses it', async () => {
    api.slack.mockResolvedValue(makeApiResponse(400, { error: { code: 'VALIDATION_ERROR', details: { fieldErrors: { channel: ['x'] } } } }));
    await renderScreen();
    await pickChannel('#dev');
    await save();

    expect(screen.getByText(m['feeds.notify.channel_not_selectable']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.notify.channel_required']())).not.toBeInTheDocument();
  });

  it.each([0, 1, 3000])('draws %i channels, long names wrapping and nothing animated', async (count) => {
    const long = 'x'.repeat(80);
    api.feed.mockResolvedValue(makeApiResponse(200, { feed: makeFeed({ name: LONG_FEED_NAME }) }));
    api.channels.mockResolvedValue(
      makeApiResponse(200, {
        available: true,
        reason: null,
        channels: Array.from({ length: count }, (_, i) => ({ id: `C${i}`, name: `${long}${i}`, isMember: true, isPrivate: i % 2 === 0 })),
        privateChannels: 'included',
      }),
    );
    serve({ owner: { id: 'u1', name: long } });
    const { container } = await renderScreen();
    await waitFor(() => expect(channelInput()).toBeEnabled());
    fireEvent.focus(channelInput());

    expect(screen.queryAllByRole('option')).toHaveLength(Math.min(count, 50));
    expect(screen.getByRole('link', { name: LONG_FEED_NAME }).querySelector('span')).toHaveClass('[overflow-wrap:anywhere]');
    expect(screen.getByText(m['feeds.notify.owner_only']({ name: long }))).toHaveClass('[overflow-wrap:anywhere]');
    expect(container.querySelector('[class*="animate-"]')).toBeNull();
  });
});

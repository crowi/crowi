import type { FeedNotificationSettingsResponse } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

const api = vi.hoisted(() => ({ settings: vi.fn(), slack: vi.fn(), crowi: vi.fn(), resume: vi.fn(), test: vi.fn(), channels: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: {
      ':id': {
        notify: {
          $get: api.settings,
          crowi: { $patch: api.crowi },
          slack: { $patch: api.slack, test: { $post: api.test }, resume: { $post: api.resume }, channels: { $get: api.channels } },
        },
      },
    },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

import { feedKeys } from './feed-api';
import {
  feedNotifyKeys,
  useSlackChannels,
  useTestSendFeedSlack,
  useUpdateFeedCrowiNotification,
  useUpdateFeedSlackNotification,
} from './use-feed-notifications';

const stored = { canEdit: true, crowi: { enabled: false } } as FeedNotificationSettingsResponse;

function setup<T>(hook: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(feedNotifyKeys.settings('feed-1', 'u1'), stored);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(hook, { wrapper }) };
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
});

describe('feed notification hooks', () => {
  it('puts the new Crowi switch into the cached settings', async () => {
    api.crowi.mockResolvedValue(makeApiResponse(200, { enabled: true }));
    const { client, result } = setup(() => useUpdateFeedCrowiNotification('feed-1'));

    await act(() => result.current.mutateAsync(true));

    expect(api.crowi).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { enabled: true } });
    expect(client.getQueryData(feedNotifyKeys.settings('feed-1', 'u1'))).toMatchObject({ crowi: { enabled: true } });
  });

  it('replaces the cached settings after a Slack save and marks the feed and the lists stale', async () => {
    const saved = { ...stored, feedId: 'feed-1' };
    api.slack.mockResolvedValue(makeApiResponse(200, saved));
    const { client, result } = setup(() => useUpdateFeedSlackNotification('feed-1'));
    const invalidate = vi.spyOn(client, 'invalidateQueries');

    await act(() => result.current.mutateAsync({ enabled: true }));

    expect(api.slack).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { enabled: true } });
    expect(client.getQueryData(feedNotifyKeys.settings('feed-1', 'u1'))).toEqual(saved);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.detailOf('feed-1') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.lists });
  });

  it.each([
    [200, { ok: true }, undefined],
    [429, { error: { code: 'RATE_LIMITED', details: { retryAfterSeconds: 42 } } }, { status: 429, retryAfterSeconds: 42 }],
    [400, { error: { code: 'VALIDATION_ERROR', details: { fieldErrors: { channel: ['x'] } } } }, { status: 400, fieldErrors: { channel: ['x'] } }],
    [
      502,
      { error: { code: 'FEED_DIGEST_SEND_FAILED', details: { reason: 'channel-unavailable', retryable: false } } },
      { status: 502, reason: 'channel-unavailable' },
    ],
    [503, { error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }],
  ])('reads a %i answer to a test', async (status, body, expected) => {
    api.test.mockResolvedValue(makeApiResponse(status, body));
    const { result } = setup(() => useTestSendFeedSlack('feed-1'));

    const outcome = result.current.mutateAsync();
    if (expected) await act(() => expect(outcome).rejects.toMatchObject(expected));
    else await act(() => expect(outcome).resolves.toEqual({ ok: true }));
  });

  it.each([
    ['someone who cannot edit', { canEdit: false, available: true }],
    ['a wiki that cannot post', { canEdit: true, available: false }],
  ])('does not ask for the channels for %s', async (_label, options) => {
    const { result } = setup(() => useSlackChannels('feed-1', options));
    await act(async () => {});

    expect(result.current.fetchStatus).toBe('idle');
    expect(api.channels).not.toHaveBeenCalled();
  });

  it('asks for them once for the owner', async () => {
    api.channels.mockResolvedValue(makeApiResponse(200, { available: true, reason: null, channels: [] }));
    const { result } = setup(() => useSlackChannels('feed-1', { canEdit: true, available: true }));

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.channels).toHaveBeenCalledTimes(1);
  });
});

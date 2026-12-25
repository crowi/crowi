'use client';

import type { FeedNotificationSettingsResponse, SlackChannelListResponse, UpdateFeedSlackNotificationRequest } from '@crowi/api-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { feedKeys, freshness, queryMeta, toFeedApiError } from './feed-api';
import { useAuth } from './use-auth';

export const feedNotifyKeys = {
  // `canEdit` depends on the reader, so what is cached per feed is cached per account.
  settings: (id: string, actorId: string) => ['feeds', 'notify', id, actorId] as const,
  // Outside `feeds`, so nothing that refreshes feeds reads Slack's list again.
  channels: (id: string, actorId: string) => ['feed-slack-channels', id, actorId] as const,
};

function useSettingsKey(id: string) {
  const actorId = useAuth().user?.id ?? '';
  return feedNotifyKeys.settings(id, actorId);
}

export function useFeedNotificationSettings(id: string) {
  const { user } = useAuth();
  const queryKey = useSettingsKey(id);
  return useQuery({
    queryKey,
    queryFn: async (): Promise<FeedNotificationSettingsResponse> => {
      const response = await apiClient.feeds[':id'].notify.$get({ param: { id } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: !!user,
    ...freshness,
  });
}

/** Only the owner may read the list; asking as anyone else would be refused. */
export function useSlackChannels(id: string, { canEdit, available }: { canEdit: boolean; available: boolean }) {
  const actorId = useAuth().user?.id ?? '';
  return useQuery({
    queryKey: feedNotifyKeys.channels(id, actorId),
    queryFn: async (): Promise<SlackChannelListResponse> => {
      const response = await apiClient.feeds[':id'].notify.slack.channels.$get({ param: { id } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: canEdit && available && !!actorId,
    // Read once each time the screen is opened.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: queryMeta,
  });
}

export function useUpdateFeedSlackNotification(id: string) {
  const queryClient = useQueryClient();
  const settingsKey = useSettingsKey(id);
  return useMutation({
    mutationFn: async (request: UpdateFeedSlackNotificationRequest): Promise<FeedNotificationSettingsResponse> => {
      const response = await apiClient.feeds[':id'].notify.slack.$patch({ param: { id }, json: request });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: async (settings) => {
      await queryClient.cancelQueries({ queryKey: settingsKey });
      queryClient.setQueryData(settingsKey, settings);
      // The cover and the list read the Slack line from the feed itself.
      void queryClient.invalidateQueries({ queryKey: feedKeys.detailOf(id) });
      void queryClient.invalidateQueries({ queryKey: feedKeys.lists });
    },
  });
}

export function useUpdateFeedCrowiNotification(id: string) {
  const queryClient = useQueryClient();
  const settingsKey = useSettingsKey(id);
  return useMutation({
    mutationFn: async (enabled: boolean) => {
      const response = await apiClient.feeds[':id'].notify.crowi.$patch({ param: { id }, json: { enabled } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: async (crowi) => {
      await queryClient.cancelQueries({ queryKey: settingsKey });
      queryClient.setQueryData<FeedNotificationSettingsResponse>(settingsKey, (settings) => settings && { ...settings, crowi });
    },
  });
}

export function useResumeFeedSlack(id: string) {
  const queryClient = useQueryClient();
  const settingsKey = useSettingsKey(id);
  return useMutation({
    mutationFn: async (): Promise<FeedNotificationSettingsResponse> => {
      const response = await apiClient.feeds[':id'].notify.slack.resume.$post({ param: { id } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: async (settings) => {
      await queryClient.cancelQueries({ queryKey: settingsKey });
      queryClient.setQueryData(settingsKey, settings);
    },
  });
}

export function useTestSendFeedSlack(id: string) {
  return useMutation({
    mutationFn: async () => {
      const response = await apiClient.feeds[':id'].notify.slack.test.$post({ param: { id } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
  });
}

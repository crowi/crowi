/**
 * RFC-0027 — the channel list behind a feed's Slack settings. Authentication is the `/feeds/*` apply
 * `registerFeedRoutes` installs, so this registers after it.
 */
import { getFeedSlackChannelsRoute } from '@crowi/api-contract';
import type { FeedChannelListResult } from '@crowi/plugin-api';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import type { FeedServices } from 'src/service/feed';
import { confirmedEmailOf } from 'src/service/feed-notification';

import type { CrowiRouteApp } from '../app';
import { applyScope } from '../middleware/require-scope';
import { FEED_FORBIDDEN_BODY, FEED_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:feed-slack');

export const registerFeedSlackRoutes = (app: CrowiRouteApp, crowi: Crowi, { feedServices }: { feedServices: Pick<FeedServices, 'getFeed'> }) => {
  // The same people who may change the Slack settings.
  applyScope(app, getFeedSlackChannelsRoute, 'feeds:write');
  applyScope(app, getFeedSlackChannelsRoute, 'pages:read');

  const listChannels = async (viewerEmail: string | null): Promise<FeedChannelListResult> => {
    const directory = crowi.pluginRegistries?.feedChannel?.get('slack');
    if (!directory) return { ok: false, code: 'not-configured' };
    try {
      return await directory.listChannels({ viewerEmail });
    } catch {
      return { ok: false, code: 'transient' };
    }
  };

  return app.openapi(getFeedSlackChannelsRoute, async (c) => {
    const { id } = c.req.valid('param');
    const actorId = c.get('user')._id.toString();
    c.header('Cache-Control', 'private, no-store');
    const found = await feedServices.getFeed({ actorId, hasRolesReadScope: false, feedId: id });
    if (found.kind !== 'ok') return c.json(FEED_NOT_FOUND_BODY, 404);
    if (found.response.feed.owner.id !== actorId) return c.json(FEED_FORBIDDEN_BODY, 403);

    const result = await listChannels(confirmedEmailOf(c.get('user')));
    // No address or channel name: only the codes.
    debug('listChannels %s %s', id, result.ok ? `ok private=${result.privateChannels}` : result.code);
    if (!result.ok) {
      // A list has no destination, so a driver has no business reporting one as unavailable.
      const reason = result.code === 'channel-unavailable' ? ('rejected' as const) : result.code;
      return c.json({ available: false, reason, channels: [], truncated: false, privateChannels: 'unavailable' as const }, 200);
    }
    // Only these fields: a directory may hand over more than the response carries.
    const channels = result.channels.map(({ id, name, isMember, isPrivate }) => ({ id, name, isMember, isPrivate }));
    return c.json({ available: true, reason: null, channels, truncated: result.truncated, privateChannels: result.privateChannels }, 200);
  });
};

'use client';

import type { FeedNotificationContent, FeedNotificationSettingsResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

export interface FeedNotifyPreviewProps {
  feedName: string;
  /** The language the message is sent in, which may differ from the screen's. */
  messageLocale: FeedNotificationSettingsResponse['messageLocale'];
  content: FeedNotificationContent;
}

// A picture of Slack, which is light in either theme.
const BOX = { background: '#fff', color: '#1d1c1d', borderColor: '#ddd', colorScheme: 'light' } as const;
const BOT = { background: '#e8e8e8', color: '#555' };
const MUTED = { color: '#616061' };
const LINK = { color: '#1264a3' };
const QUOTE = { borderLeft: '4px solid #d5d5d5', paddingLeft: 10, color: '#454245' };

export function FeedNotifyPreview({ feedName, messageLocale, content }: FeedNotifyPreviewProps) {
  const options = { locale: messageLocale };
  const items = [
    {
      title: m['feeds.notify.preview.title_1']({}, options),
      author: m['feeds.notify.preview.author_1']({}, options),
      excerpt: m['feeds.notify.preview.excerpt_1']({}, options),
    },
    {
      title: m['feeds.notify.preview.title_2']({}, options),
      author: m['feeds.notify.preview.author_2']({}, options),
      excerpt: m['feeds.notify.preview.excerpt_2']({}, options),
    },
  ];

  return (
    <div lang={messageLocale} className="rounded-lg border px-4 py-3 text-sm [overflow-wrap:anywhere]" style={BOX}>
      <span className="font-semibold">Crowi</span>
      <span className="mx-1.5 rounded px-1 text-xs" style={BOT}>
        {m['feeds.notify.preview.bot']({}, options)}
      </span>
      <span className="text-xs" style={MUTED}>
        9:00
      </span>
      <div>
        <span className="font-semibold">{feedName}</span>: {m['feeds.notify.preview.pages']({ count: 2 }, options)}
      </div>
      {items.map((item) => (
        <div key={item.title} className="my-1.5" style={QUOTE}>
          <span className="font-semibold" style={LINK}>
            {item.title}
          </span>
          <div className="text-xs" style={MUTED}>
            {item.author}
          </div>
          {content === 'title_and_excerpt' && <div>{item.excerpt}</div>}
        </div>
      ))}
      <span className="font-semibold" style={LINK}>
        {m['feeds.notify.preview.read_all']({}, options)}
      </span>
    </div>
  );
}

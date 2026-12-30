'use client';

import type { Notification } from '@crowi/api-contract';
import { buildNotificationMessage, splitMessageSegments } from '@/lib/notification-format';

/**
 * Renders a notification's human-readable message with the page name and the
 * action verb emphasised in bold (the `**...**` runs the message templates
 * mark — see `splitMessageSegments`). Shared by the bell dropdown and the
 * full notification list so both surfaces emphasise the same parts.
 */
export function NotificationMessage({ notification }: { notification: Notification }) {
  const message = buildNotificationMessage(notification);
  // A proposal's message has no markers, and a name in it may hold `**`.
  const segments = notification.action === 'ACCESS_CHANGE' ? [{ text: message, bold: false }] : splitMessageSegments(message);
  return (
    <>
      {segments.map((segment, i) =>
        segment.bold ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are a stable render-only split of one string
          <strong key={i} className="font-semibold text-foreground">
            {segment.text}
          </strong>
        ) : (
          // Plain runs need no wrapper — a bare string in the array carries
          // its position implicitly (only the <strong> elements need a key).
          segment.text
        ),
      )}
    </>
  );
}

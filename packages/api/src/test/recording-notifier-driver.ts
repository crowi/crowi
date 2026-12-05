/**
 * Shared test helper for asserting what reaches the notifier drivers (Slack, webhooks, ...).
 *
 * Patches `active.notifiers` directly instead of going through `PluginManager.activate`, which would need a
 * fully loaded plugin package: the registry shape is the only contract `Notification.upsertByActivity` depends on.
 */
import type { NotificationPayload, NotifierDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { crowi } from './setup';

/** Runs `run` with one recording driver as the only active notifier, and restores the registry afterwards. */
export async function withRecordingNotifierDriver(run: (sent: NotificationPayload[]) => Promise<void>): Promise<void> {
  const sent: NotificationPayload[] = [];
  const driver: NotifierDriver = {
    async send(payload) {
      sent.push(payload);
    },
  };
  const original = crowi.pluginRegistries;
  crowi.pluginRegistries = { ...(original ?? ({} as never)), active: { ...(original?.active ?? {}), notifiers: [driver] } } as never;
  try {
    await run(sent);
    // The forwarder is fire-and-forget — flush the microtask queue once.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    crowi.pluginRegistries = original;
  }
}

/** The sends addressed to `userId`, matched on the `user=<id> ` marker the notification body carries. */
export const sentTo = (sent: NotificationPayload[], userId: Types.ObjectId): NotificationPayload[] =>
  sent.filter((payload) => payload.body.includes(`user=${String(userId)} `));

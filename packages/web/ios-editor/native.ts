/** The one bridge to the app: a `WKScriptMessageHandlerWithReply` named `crowi`. */
interface NativeHandler {
  postMessage(message: unknown): Promise<unknown>;
}

export interface PeerMessage {
  clientId: number;
  id: string;
  username: string;
  name: string;
  image: string | null;
  color: string;
}

export type StoppedReason = 'revoked' | 'gone' | 'unauthorized' | 'forbidden';

/** What the script tells the app. The app answers only `token`, which goes through `askNative`. */
export type NativeMessage =
  | { type: 'loaded' }
  | { type: 'ready'; length: number }
  | { type: 'status'; status: 'connecting' | 'connected' | 'disconnected' }
  | { type: 'sync'; synced: boolean; unsent: boolean; text: string | null }
  | { type: 'readonly'; readonly: boolean; replacing: boolean }
  | { type: 'peers'; peers: PeerMessage[] }
  | { type: 'diverged'; text: string }
  | { type: 'stopped'; reason: StoppedReason; text: string; keep: boolean }
  | { type: 'page-changed'; reason: string }
  | { type: 'error'; message: string };

export interface TokenReply {
  wsToken: string;
  readonly: boolean;
}

function handler(): NativeHandler | undefined {
  return (window as unknown as { webkit?: { messageHandlers?: { crowi?: NativeHandler } } }).webkit?.messageHandlers?.crowi;
}

export function askNative(message: { type: 'token' }): Promise<unknown> {
  const native = handler();
  if (!native) return Promise.reject(new Error('the native bridge is not available'));
  return native.postMessage(message);
}

export function tellNative(message: NativeMessage): void {
  void handler()
    ?.postMessage(message)
    .catch(() => undefined);
}
